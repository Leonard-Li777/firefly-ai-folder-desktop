/**
 * 官方预置工作流本地事实源 (Local Workflow Source)
 * 由 apps/desktop/build/extraResources/configs/local_workflow_zh-CN.json 清理而来
 *
 * 核心架构准则（SSOT 与零冗余）：
 * 1. 彻底删除 workspace_config 下的冗余字段 derivedSnapshot、namingPattern、namingTemplate；
 * 2. 78 套工作流的 baseAIConfig 仅有 2 种取值（LIGHT / FULL），抽取为共享预设并由键引用；
 * 3. 面向用户文本 100% 显式包裹 t('字面量')，供 voerkai18n 构建期静态 AST 提取；
 * 4. 树形结构 preset_directory_tree 包含全量层级信息，叶子 paths 纯动态派生。
 */

import { t } from '@app/languages'
import { concept, normalizeLogicalPath } from '@firefly/shared'
import type {
  WorkspaceConfigReady,
  BaseAIConfig,
  IFilterRule,
  TechnicalEngineParameters,
  LayoutKey,
  WorkflowMatchMarkers
} from '@firefly/types'

/** 目录树节点定义 */
export interface DirectoryTreeNode {
  name: string
  /** 可选受控概念码数组（#162 Pivot-Option A）：经 tag_aliases 按当前语言物化并注入 templateKeywordsMap */
  conceptCodes?: string[]
  children?: DirectoryTreeNode[]
}

/**
 * 【窄边界局部适配 · Group A 合流接缝】
 * 本区块按 L3 规格书 §2.1 / §2.2 的冻结字段名先行本地落地；
 * Group A 合流后整体切换引用 @firefly/types 的 WorkspaceAIConfig /
 * WorkspacePluginId / DEFAULT_UNBOUND_AI_CONFIG 并删除本局部定义。
 */

/**
 * 剥离全局向量底座控制权后的工作区 AI 参数基石：
 * 14 个必填标量，禁用 embeddingProfile 与 mrlDimension（编译期封堵底座读写通道）
 */
export type LocalWorkspaceAIConfig = Required<
  Omit<TechnicalEngineParameters, 'embeddingProfile' | 'mrlDimension'>
>

/** 目录级可配置插件封闭字典（Group A 合流后切换 @firefly/shared 唯一事实源） */
export const WORKSPACE_CONFIGURABLE_PLUGIN_IDS = [
  'asr_sensevoice_onnx',
  'perception_nsfw',
  'archive_vfs_parser',
  'face_recognition_tool',
  'object_detection_pro',
  'password_vault_cracker',
  'image_video_enhance',
  'image_video_deobfuscate',
  'image_video_dewatermark',
  'file_ai_cover',
  'pack-pro-design'
] as const

export type WorkspacePluginId = (typeof WORKSPACE_CONFIGURABLE_PLUGIN_IDS)[number]

/** 7 大业务主题画像簇键 (§3.1) */
export type WorkflowAIPresetKey =
  | 'PHOTO_GALLERY'
  | 'CODE_DEVOPS'
  | 'SCAN_DOSSIER_OCR'
  | 'OFFICE_RESEARCH_DOC'
  | 'VIDEO_CREATOR'
  | 'AUDIO_VOICE_RECORD'
  | 'MIXED_INBOX'

/**
 * 未绑定工作流与第 71 个通用流唯一系统默认基线配置（对齐 MIXED_INBOX 策略，§2.1 冻结值）
 */
export const DEFAULT_UNBOUND_AI_CONFIG: LocalWorkspaceAIConfig = {
  analysisMode: 'full',
  videoQuotaMax: 24,
  videoCutSensitivity: 'medium',
  videoSoftTokenBudget: 48,
  videoAsrDurationSec: 30,
  videoAnalyzeDurationSec: 10800,
  audioAnalysisDurationSec: 60,
  enableImageOcr: true,
  ocrModelSize: 'tiny',
  maxContentSizeKb: 4096,
  extractPages: 3,
  maxDocumentOcrItems: 3,
  enableOfficeCover: false,
  reuseBasicAnalysisData: true,
  clipTextEnabled: true,
  qualityScorePrompt: '',
  tagGenerationPrompt: '',
  enableUnitRecognition: false,
  unitRecognitionPrompt: ''
}

/** 单套预置工作流的声明模型 (文案经 t() 包裹) */
export interface LocalWorkflowDefinition {
  id: string
  /** 身份蓝图目录模板稳定 ID（SSOT 内声明，替代脚本侧 WORKFLOW_ID_TO_TEMPLATE_ID 硬编码表） */
  templateId?: string
  /**
   * 目录模板类型：`classification`（按资产类别平铺归档）或 `workflow`（按处理阶段推进）。
   * 必须与 `BlueprintStaticTemplate.template_type` 同源——烘焙侧不再默认兜底成 workflow，
   * 否则「分类」模板在身份蓝图选择页会被标成「工作流」。
   */
  templateType?: 'classification' | 'workflow'
  /** 目标身份 ID 列表（身份蓝图目录模板与身份的绑定事实源，烘焙期物化为 target_identities） */
  targetIdentityIds?: string[]
  name: string
  summary: string
  version: '1.0.0'
  persona: string
  category: 'office' | 'creative' | 'entertainment'
  naming_pattern: string
  naming_template: string
  preset_directory_tree: DirectoryTreeNode[]
  icon_svg: string
  extensionWeights: Record<string, number>
  customIncludeRules: IFilterRule[]
  customExcludeRules: IFilterRule[]
  /** 所属业务主题画像簇 (§3.3 映射总表) */
  aiPresetKey: WorkflowAIPresetKey
  /** 单工作流个性化参数微调（仅用于官方定义继承裁剪，绝不混入用户 overrides） */
  aiOverrides?: Partial<LocalWorkspaceAIConfig>
  /** 本工作流默认开启的目录级插件列表（显式声明，覆盖画像簇默认清单） */
  enabledWorkspacePlugins?: WorkspacePluginId[]
  /** 多义扩展名显式消歧声明（如 .ts 在影院/影音库中作为 MPEG-TS 视频流而非 TypeScript） */
  mediaFlags?: {
    tsAsVideo?: boolean
  }
  /** 通用目录/文件名特征匹配声明（独立于 customIncludeRules，命中即 T1 直通） */
  matchMarkers?: WorkflowMatchMarkers
  /** 工作流适配/推荐布局模式（可选，未声明时继承画像簇基准，手机相册等显式重载为 all-row） */
  defaultLayout?: LayoutKey
}

interface WorkflowAIPreset {
  baseAIConfig: LocalWorkspaceAIConfig
  workflowPluginDefaults: WorkspacePluginId[]
  defaultLayout: LayoutKey
}

/**
 * 7 大业务主题画像簇全量基准 (§3.1)：
 * §3.3 总表未单独覆写的字段一律继承所属画像簇基准；
 * 使用函数动态返回，确保切换语言后预置提示词 t('...') 实时刷新（AGENTS.md §2）。
 */
export function getWorkflowAiPresets(): Record<WorkflowAIPresetKey, WorkflowAIPreset> {
  return {
    PHOTO_GALLERY: {
      baseAIConfig: {
        analysisMode: 'full',
        videoQuotaMax: 16,
        videoCutSensitivity: 'low',
        videoSoftTokenBudget: 48,
        videoAsrDurationSec: 0,
        videoAnalyzeDurationSec: 300,
        audioAnalysisDurationSec: 0,
        enableImageOcr: false,
        ocrModelSize: 'tiny',
        maxContentSizeKb: 2048,
        extractPages: 2,
        maxDocumentOcrItems: 0,
        enableOfficeCover: false,
        reuseBasicAnalysisData: true,
        clipTextEnabled: true,
        qualityScorePrompt: t('侧重画面清晰度、构图与光影层次，忽略截图类低质感杂图'),
        tagGenerationPrompt: t('优先提炼拍摄场景、主体人物/物体、光线氛围与画面风格标签'),
        enableUnitRecognition: true,
        unitRecognitionPrompt: ''
      },
      workflowPluginDefaults: ['perception_nsfw', 'face_recognition_tool', 'object_detection_pro'],
      defaultLayout: 'tri'
    },
    SCAN_DOSSIER_OCR: {
      baseAIConfig: {
        analysisMode: 'full',
        videoQuotaMax: 16,
        videoCutSensitivity: 'medium',
        videoSoftTokenBudget: 48,
        videoAsrDurationSec: 0,
        videoAnalyzeDurationSec: 300,
        audioAnalysisDurationSec: 0,
        enableImageOcr: true,
        ocrModelSize: 'small',
        maxContentSizeKb: 8192,
        extractPages: 10,
        maxDocumentOcrItems: 15,
        enableOfficeCover: true,
        reuseBasicAnalysisData: true,
        clipTextEnabled: true,
        qualityScorePrompt: t('侧重文档清晰度、关键印章/签字与票据字段完整度，模糊残缺页降分'),
        tagGenerationPrompt: t('优先提取单据类型、签署主体、日期年份、项目或案件名称'),
        enableUnitRecognition: false,
        unitRecognitionPrompt: ''
      },
      workflowPluginDefaults: ['archive_vfs_parser'],
      defaultLayout: 'all-row'
    },
    OFFICE_RESEARCH_DOC: {
      baseAIConfig: {
        analysisMode: 'full',
        videoQuotaMax: 16,
        videoCutSensitivity: 'low',
        videoSoftTokenBudget: 48,
        videoAsrDurationSec: 0,
        videoAnalyzeDurationSec: 300,
        audioAnalysisDurationSec: 0,
        enableImageOcr: true,
        ocrModelSize: 'tiny',
        maxContentSizeKb: 4096,
        extractPages: 5,
        maxDocumentOcrItems: 5,
        enableOfficeCover: true,
        reuseBasicAnalysisData: true,
        clipTextEnabled: true,
        qualityScorePrompt: t('侧重正文结构完整度、信息密度与核心结论清晰度'),
        tagGenerationPrompt: t('优先提炼文档主题、所属项目/业务模块、文档类型与版本阶段'),
        enableUnitRecognition: false,
        unitRecognitionPrompt: ''
      },
      workflowPluginDefaults: ['archive_vfs_parser'],
      defaultLayout: 'all-row'
    },
    VIDEO_CREATOR: {
      baseAIConfig: {
        analysisMode: 'full',
        // 升维 B：对齐 balanced_search 预设，根治「深参数基准 + 个别工作流降 quota」错配
        videoQuotaMax: 40,
        videoCutSensitivity: 'medium',
        videoSoftTokenBudget: 48,
        videoAsrDurationSec: 60,
        videoAnalyzeDurationSec: 10800,
        audioAnalysisDurationSec: 90,
        enableImageOcr: false,
        ocrModelSize: 'tiny',
        maxContentSizeKb: 2048,
        extractPages: 2,
        maxDocumentOcrItems: 0,
        enableOfficeCover: false,
        reuseBasicAnalysisData: true,
        clipTextEnabled: true,
        qualityScorePrompt: t('侧重画面稳定性、清晰度与叙事完整性，黑屏或严重抖动片段降分'),
        tagGenerationPrompt: t('优先提炼拍摄场景、景别机位、人物动作、画面情绪与素材用途'),
        enableUnitRecognition: true,
        unitRecognitionPrompt: ''
      },
      workflowPluginDefaults: [
        'asr_sensevoice_onnx',
        'perception_nsfw',
        'face_recognition_tool',
        'object_detection_pro'
      ],
      defaultLayout: 'tri'
    },
    AUDIO_VOICE_RECORD: {
      baseAIConfig: {
        analysisMode: 'full',
        videoQuotaMax: 16,
        videoCutSensitivity: 'low',
        videoSoftTokenBudget: 48,
        videoAsrDurationSec: 60,
        videoAnalyzeDurationSec: 300,
        audioAnalysisDurationSec: 180,
        enableImageOcr: false,
        ocrModelSize: 'tiny',
        maxContentSizeKb: 2048,
        extractPages: 2,
        maxDocumentOcrItems: 0,
        enableOfficeCover: false,
        reuseBasicAnalysisData: true,
        clipTextEnabled: true,
        qualityScorePrompt: t('侧重人声清晰度、有效内容密度与低底噪表现'),
        tagGenerationPrompt: t('优先提炼讨论主题、发言场景、课程/会议名称与关键结论'),
        enableUnitRecognition: true,
        unitRecognitionPrompt: ''
      },
      workflowPluginDefaults: ['asr_sensevoice_onnx', 'archive_vfs_parser'],
      defaultLayout: 'all-row'
    },
    CODE_DEVOPS: {
      baseAIConfig: {
        analysisMode: 'full',
        videoQuotaMax: 8,
        videoCutSensitivity: 'low',
        videoSoftTokenBudget: 48,
        videoAsrDurationSec: 0,
        videoAnalyzeDurationSec: 300,
        audioAnalysisDurationSec: 0,
        enableImageOcr: false,
        ocrModelSize: 'tiny',
        maxContentSizeKb: 4096,
        extractPages: 2,
        maxDocumentOcrItems: 0,
        enableOfficeCover: false,
        reuseBasicAnalysisData: true,
        clipTextEnabled: true,
        qualityScorePrompt: t('侧重技术文档与配置说明的可读性、结构清晰度与参考价值'),
        tagGenerationPrompt: t('优先提炼所属项目、技术栈、模块用途与环境类型'),
        enableUnitRecognition: true,
        unitRecognitionPrompt: ''
      },
      workflowPluginDefaults: ['archive_vfs_parser'],
      defaultLayout: 'all-row'
    },
    MIXED_INBOX: {
      baseAIConfig: {
        analysisMode: 'full',
        videoQuotaMax: 24,
        videoCutSensitivity: 'medium',
        videoSoftTokenBudget: 48,
        videoAsrDurationSec: 30,
        videoAnalyzeDurationSec: 10800,
        audioAnalysisDurationSec: 60,
        enableImageOcr: true,
        ocrModelSize: 'tiny',
        maxContentSizeKb: 4096,
        extractPages: 3,
        maxDocumentOcrItems: 3,
        enableOfficeCover: false,
        reuseBasicAnalysisData: true,
        clipTextEnabled: true,
        qualityScorePrompt: '',
        tagGenerationPrompt: '',
        enableUnitRecognition: false,
        unitRecognitionPrompt: ''
      },
      workflowPluginDefaults: [
        'asr_sensevoice_onnx',
        'perception_nsfw',
        'archive_vfs_parser',
        'password_vault_cracker'
      ],
      defaultLayout: 'all-row'
    }
  }
}

/** 78 套官方预置工作流的声明数据 (仅用户可见文案经 t() 包裹) */

const getWorkflowDefinitions = (): LocalWorkflowDefinition[] => [
  {
    id: 'builtin.workflow.design-dev',
    templateId: 'tpl_ui_ux_standard',
    targetIdentityIds: ['id.researcher.ux', 'id.designer.ui', 'id.designer.graphic'],
    name: t('UI/UX 设计素材库'),
    summary: t('基于项目与基础资产解耦的标准化设计团队工作流'),
    version: '1.0.0',
    persona: 'designer',
    category: 'creative',
    naming_pattern: t('[业务模块]_[页面名称]_[状态变体]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('10-设计规范与组件库'),
        children: [
          { name: t('01-全局设计系统') },
          { name: t('02-原子组件与模板') },
          { name: t('03-设计Token与变量') }
        ]
      },
      {
        name: t('20-通用设计素材'),
        children: [
          { name: t('01-图标素材与SVG') },
          { name: t('02-高清位图与背景') },
          { name: t('03-插画与贴纸素材') }
        ]
      },
      {
        name: t('30-项目交付'),
        children: [
          { name: t('01-原型图与交互稿') },
          { name: t('02-标注切图导出') },
          { name: t('03-交付说明文档') }
        ]
      },
      {
        name: t('40-设计灵感与竞品归档'),
        children: [
          { name: t('01-竞品截图归档') },
          { name: t('02-设计灵感收藏') },
          { name: t('03-行业案例参考') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.fig': 0.2657,
      '.sketch': 0.1139,
      '.xd': 0.0949,
      '.psd': 0.1898,
      '.ai': 0.0949,
      '.svg': 0.0949,
      '.png': 0.0949,
      '.psb': 0.003,
      '.af': 0.003,
      '.afdesign': 0.003,
      '.afphoto': 0.003,
      '.afpub': 0.003,
      '.eps': 0.003,
      '.cdr': 0.003,
      '.idml': 0.003,
      '.lottie': 0.003,
      '.excalidraw': 0.003,
      '.drawio': 0.003,
      '.ttf': 0.003,
      '.otf': 0.003,
      '.woff': 0.003,
      '.woff2': 0.003,
      '.ttc': 0.003,
      '.eot': 0.003
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.design-dev-exclusive-1',
        type: 'extension',
        value: '.fig',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-exclusive-2',
        type: 'extension',
        value: '.sketch',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-exclusive-3',
        type: 'extension',
        value: '.xd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-common-1',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-common-2',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-common-3',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-common-4',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-psb',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-af',
        type: 'extension',
        value: '.af',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-afdesign',
        type: 'extension',
        value: '.afdesign',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-afpub',
        type: 'extension',
        value: '.afpub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-eps',
        type: 'extension',
        value: '.eps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-cdr',
        type: 'extension',
        value: '.cdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-idml',
        type: 'extension',
        value: '.idml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-excalidraw',
        type: 'extension',
        value: '.excalidraw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-drawio',
        type: 'extension',
        value: '.drawio',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-woff',
        type: 'extension',
        value: '.woff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-woff2',
        type: 'extension',
        value: '.woff2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-ttc',
        type: 'extension',
        value: '.ttc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.design-dev-ext-eot',
        type: 'extension',
        value: '.eot',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8, maxDocumentOcrItems: 3, extractPages: 3 },
    enabledWorkspacePlugins: ['perception_nsfw']
  },
  {
    id: 'builtin.workflow.frontend-dev',
    templateId: 'tpl_frontend_dev',
    targetIdentityIds: [
      'id.student.self_learner',
      'id.dev.frontend',
      'id.dev.fullstack',
      'id.dev.mobile'
    ],
    name: t('现代前端与客户端工程工作流'),
    summary: t('包含构建包、静态资源、端侧测试与发布脚本的规范拓扑'),
    version: '1.0.0',
    persona: 'engineer',
    category: 'office',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-工程源码与组件'),
        children: [{ name: t('核心业务模块') }, { name: t('公共组件库') }, { name: t('工具函数') }]
      },
      {
        name: t('02-静态资源'),
        children: [{ name: t('图标素材') }, { name: t('多媒体文件') }, { name: t('字体文件') }]
      },
      {
        name: t('03-环境与接口配置'),
        children: [
          { name: t('接口Mock数据') },
          { name: t('本地开发配置') },
          { name: t('CI-CD配置') }
        ]
      },
      {
        name: t('04-编译打包交付'),
        children: [{ name: t('构建产物') }, { name: t('版本发布包') }, { name: t('部署清单') }]
      },
      {
        name: t('05-测试报告与缺陷排查'),
        children: [
          { name: t('01-单元测试报告') },
          { name: t('02-E2E测试报告') },
          { name: t('03-缺陷跟踪清单') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.vue': 0.1453,
      '.tsx': 0.1453,
      '.jsx': 0.1453,
      '.svelte': 0.1453,
      '.ts': 0.0727,
      '.js': 0.0727,
      '.css': 0.0727,
      '.html': 0.0727,
      '.json': 0.073,
      '.svg': 0.005,
      '.lottie': 0.005,
      '.woff': 0.005,
      '.woff2': 0.005,
      '.ttf': 0.005,
      '.otf': 0.005,
      '.eot': 0.005,
      '.excalidraw': 0.005,
      '.glb': 0.005,
      '.gltf': 0.005,
      '.ktx2': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.frontend-dev-exclusive-1',
        type: 'extension',
        value: '.vue',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-exclusive-2',
        type: 'extension',
        value: '.tsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-exclusive-3',
        type: 'extension',
        value: '.jsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-exclusive-4',
        type: 'extension',
        value: '.svelte',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-common-1',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-common-2',
        type: 'extension',
        value: '.js',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-common-3',
        type: 'extension',
        value: '.css',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-common-4',
        type: 'extension',
        value: '.html',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-common-5',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-woff',
        type: 'extension',
        value: '.woff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-woff2',
        type: 'extension',
        value: '.woff2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-eot',
        type: 'extension',
        value: '.eot',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-excalidraw',
        type: 'extension',
        value: '.excalidraw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-glb',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-gltf',
        type: 'extension',
        value: '.gltf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.frontend-dev-ext-ktx2',
        type: 'extension',
        value: '.ktx2',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'CODE_DEVOPS',
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.backend-arch',
    templateId: 'tpl_backend_arch',
    targetIdentityIds: [
      'id.dev.backend',
      'id.dev.fullstack',
      'id.ops.sre',
      'id.dev.ai_ml',
      'id.dev.embedded'
    ],
    name: t('后端微服务与系统架构工作流'),
    summary: t('规范数据库迁移、API文档、K8s编排与压测日志结构'),
    version: '1.0.0',
    persona: 'engineer',
    category: 'office',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-系统设计与API文档'),
        children: [
          { name: t('接口契约定义') },
          { name: t('API设计文档') },
          { name: t('接口变更记录') }
        ]
      },
      {
        name: t('02-数据库管理'),
        children: [
          { name: t('初始建库脚本') },
          { name: t('增量迁移脚本') },
          { name: t('数据字典') }
        ]
      },
      {
        name: t('03-云原生配置'),
        children: [
          { name: t('容器镜像构建') },
          { name: t('K8s编排清单') },
          { name: t('服务发现与网关配置') }
        ]
      },
      {
        name: t('04-性能监控与排障'),
        children: [{ name: t('集中日志采集') }, { name: t('链路追踪') }, { name: t('告警规则') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.proto': 0.1667,
      '.graphql': 0.1667,
      '.sql': 0.1667,
      '.go': 0.0833,
      '.rs': 0.0833,
      '.java': 0.0833,
      '.py': 0.0833,
      '.yml': 0.0833,
      '.yaml': 0.0834
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.backend-arch-exclusive-1',
        type: 'extension',
        value: '.proto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-exclusive-2',
        type: 'extension',
        value: '.graphql',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-exclusive-3',
        type: 'extension',
        value: '.sql',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-common-1',
        type: 'extension',
        value: '.go',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-common-2',
        type: 'extension',
        value: '.rs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-common-3',
        type: 'extension',
        value: '.java',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-common-4',
        type: 'extension',
        value: '.py',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-common-5',
        type: 'extension',
        value: '.yml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.backend-arch-common-6',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'CODE_DEVOPS',
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.para-universal',
    templateId: 'tpl_para_universal',
    targetIdentityIds: [
      'id.scene.desktop_declutter',
      'id.scene.downloads_triage',
      'id.hobby.gamer',
      'id.life.tech_geek',
      'id.hobby.photographer',
      'id.life.minimalist',
      'id.life.fitness',
      'id.dev.frontend',
      'id.pm.product',
      'id.designer.ui',
      'id.creator.writer',
      'id.sales.bd',
      'id.biz.consultant',
      'id.student.undergrad',
      'id.edu.k12_teacher',
      'id.eng.architect',
      'id.scene.scratchpad_drafts'
    ],
    name: t('通用数字资产管理体系'),
    summary: t('业界公认的最适合高频数字创作者与知识工作者的经典结构 (项目/领域/资源/归档)'),
    version: '1.0.0',
    persona: 'general',
    category: 'entertainment',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-Projects (进行中项目)'),
        children: [
          { name: t('本周重点攻坚') },
          { name: t('本月里程碑') },
          { name: t('已完成攻坚项') }
        ]
      },
      {
        name: t('02-Areas (长期责任领域)'),
        children: [{ name: t('职业技能提升') }, { name: t('健康管理') }, { name: t('财务规划') }]
      },
      {
        name: t('03-Resources (知识与素材库)'),
        children: [{ name: t('行业研究报告') }, { name: t('学习课程') }, { name: t('常用模板') }]
      },
      {
        name: t('04-Archives (历史封存归档)'),
        children: [
          { name: t('2024结项归档') },
          { name: t('2025结项归档') },
          { name: t('归档索引') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.docx': 0.1667,
      '.xlsx': 0.1667,
      '.pptx': 0.1667,
      '.pdf': 0.1667,
      '.md': 0.1667,
      '.txt': 0.1665
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.para-universal-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.para-universal-common-2',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.para-universal-common-3',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.para-universal-common-4',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.para-universal-common-5',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.para-universal-common-6',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.johnny-decimal',
    templateId: 'tpl_johnny_decimal',
    targetIdentityIds: [
      'id.scene.temporary_staging',
      'id.life.homemaker',
      'id.life.digital_hoarder',
      'id.dev.backend',
      'id.finance.accountant',
      'id.finance.cashier',
      'id.hr.admin',
      'id.hr.recruiter',
      'id.legal.attorney',
      'id.researcher.faculty',
      'id.student.grad',
      'id.eng.civil_engineer'
    ],
    name: t('精准信息分类架构'),
    summary: t('绝不迷路的十进制数字编号系统，适合行政、法务与严谨结构化档案'),
    version: '1.0.0',
    persona: 'general',
    category: 'entertainment',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('10-19 组织治理与规章'),
        children: [
          { name: t('11-公司章程') },
          { name: t('12-规章制度') },
          { name: t('13-会议纪要') }
        ]
      },
      {
        name: t('20-29 财务收支与税务'),
        children: [{ name: t('21-记账凭证') }, { name: t('22-原始单据') }, { name: t('23-账簿') }]
      },
      {
        name: t('30-39 合同协议与法务'),
        children: [
          { name: t('31-采购合同') },
          { name: t('32-销售合同') },
          { name: t('33-合作协议') }
        ]
      },
      {
        name: t('40-49 资产采购与行政'),
        children: [
          { name: t('41-设备台账') },
          { name: t('42-采购验收') },
          { name: t('43-资产处置') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.1667,
      '.xlsx': 0.1667,
      '.docx': 0.1667,
      '.pptx': 0.1667,
      '.txt': 0.1667,
      '.zip': 0.1665
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.johnny-decimal-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.johnny-decimal-common-2',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.johnny-decimal-common-3',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.johnny-decimal-common-4',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.johnny-decimal-common-5',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.johnny-decimal-common-6',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.photography-raw',
    templateId: 'tpl_photography_pipeline',
    targetIdentityIds: [
      'id.hobby.photographer',
      'id.life.traveler',
      'id.scene.personal_photos_album'
    ],
    name: t('专业摄影前后端调色交付工作流'),
    summary: t('从机身RAW导入、初筛挑片、工程修图到客户交付的全流程组织'),
    version: '1.0.0',
    persona: 'photographer',
    category: 'creative',
    naming_pattern: t('[拍摄场景]_[主题主体]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-原始拍片RAW'),
        children: [
          { name: t('按拍摄日期存储') },
          { name: t('按项目分类存储') },
          { name: t('RAW原片归档') }
        ]
      },
      {
        name: t('02-精选入围Selected'),
        children: [{ name: t('初筛挑片') }, { name: t('精选入围') }, { name: t('淘汰备选') }]
      },
      {
        name: t('03-修图工程Catalogs'),
        children: [
          { name: t('Lightroom目录') },
          { name: t('PS修图源文件') },
          { name: t('调色预设LUT') }
        ]
      },
      {
        name: t('04-客户交付Exports'),
        children: [{ name: t('高清成片') }, { name: t('多尺寸导出') }, { name: t('客户确认版') }]
      },
      {
        name: t('05-网络展示Web'),
        children: [
          { name: t('压缩水印图') },
          { name: t('社交媒体尺寸') },
          { name: t('网络展示九宫格') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.cr3': 0.1211,
      '.cr2': 0.1213,
      '.arw': 0.1213,
      '.nef': 0.1213,
      '.raf': 0.1213,
      '.rw2': 0.1213,
      '.dng': 0.0606,
      '.jpg': 0.0606,
      '.tif': 0.0606,
      '.lrtemplate': 0.0606,
      '.orf': 0.005,
      '.hdr': 0.005,
      '.exr': 0.005,
      '.psd': 0.005,
      '.psb': 0.005,
      '.afphoto': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.photography-raw-exclusive-1',
        type: 'extension',
        value: '.cr3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-exclusive-2',
        type: 'extension',
        value: '.cr2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-exclusive-3',
        type: 'extension',
        value: '.arw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-exclusive-4',
        type: 'extension',
        value: '.nef',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-exclusive-5',
        type: 'extension',
        value: '.raf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-exclusive-6',
        type: 'extension',
        value: '.rw2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-common-1',
        type: 'extension',
        value: '.dng',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-common-3',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-common-4',
        type: 'extension',
        value: '.lrtemplate',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-ext-orf',
        type: 'extension',
        value: '.orf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-ext-hdr',
        type: 'extension',
        value: '.hdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-ext-exr',
        type: 'extension',
        value: '.exr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-ext-psd',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-ext-psb',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.photography-raw-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'face_recognition_tool', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.video-production',
    templateId: 'tpl_video_production',
    targetIdentityIds: [
      'id.life.audiophile_cinephile',
      'id.creator.sound_designer',
      'id.hobby.vlogger',
      'id.designer.3d',
      'id.media.collector_hoarder',
      'id.scene.video_production_clips'
    ],
    name: t('影视视听与自媒体剪辑工业管线'),
    summary: t('适配PR/FCPX/达芬奇剪辑管线，涵盖音画分离、字幕花字与多端输出'),
    version: '1.0.0',
    persona: 'videographer',
    category: 'creative',
    naming_pattern: t('[场景机位]_[片段主题]_[人物动作]'),
    naming_template: `[{TAG:${concept('画质等级')}}]{SMART_NAME}_{TAG:${concept('景别')}}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-拍摄实录Footage'),
        children: [{ name: t('分机位原片') }, { name: t('场记与打板') }, { name: t('素材清单') }]
      },
      {
        name: t('02-音频音效Audio'),
        children: [{ name: t('配乐BGM') }, { name: t('人声旁白') }, { name: t('音效素材') }]
      },
      {
        name: t('03-视觉包装Graphics'),
        children: [{ name: t('花字字幕') }, { name: t('片头片尾') }, { name: t('转场特效') }]
      },
      {
        name: t('04-剪辑工程Projects'),
        children: [
          { name: t('剪辑工程文件') },
          { name: t('工程自动备份') },
          { name: t('渲染队列') }
        ]
      },
      {
        name: t('05-成片渲染Exports'),
        children: [
          { name: t('全平台高清成片') },
          { name: t('多平台竖版切片') },
          { name: t('成片字幕版本') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.prproj': 0.1239,
      '.drp': 0.1242,
      '.aep': 0.1242,
      '.fcpxml': 0.1242,
      '.mp4': 0.1146,
      '.mov': 0.0955,
      '.mkv': 0.0573,
      '.wav': 0.0573,
      '.cube': 0.0478,
      '.srt': 0.0478,
      '.jpg': 0.0191,
      '.png': 0.0191,
      '.lottie': 0.005,
      '.exr': 0.005,
      '.hdr': 0.005,
      '.psd': 0.005,
      '.ai': 0.005,
      '.svg': 0.005,
      '.blend': 0.005,
      '.ttf': 0.005,
      '.otf': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.video-production-exclusive-1',
        type: 'extension',
        value: '.prproj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-exclusive-2',
        type: 'extension',
        value: '.drp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-exclusive-3',
        type: 'extension',
        value: '.aep',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-exclusive-4',
        type: 'extension',
        value: '.fcpxml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-3',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-4',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-5',
        type: 'extension',
        value: '.cube',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-6',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-7',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-common-8',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-exr',
        type: 'extension',
        value: '.exr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-hdr',
        type: 'extension',
        value: '.hdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-psd',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-ai',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-blend',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.video-production-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'VIDEO_CREATOR',
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'face_recognition_tool',
      'object_detection_pro'
    ]
  },
  {
    id: 'builtin.workflow.academic-thesis',
    templateId: 'tpl_academic_thesis',
    targetIdentityIds: [
      'id.researcher.faculty',
      'id.student.grad',
      'id.student.undergrad',
      'id.student.exam',
      'id.student.study_abroad',
      'id.health.doctor',
      'id.scene.study_research_docs'
    ],
    name: t('学术科研、开题与学位论文工作流'),
    summary: t('论文开题、文献精读、实验原始记录与学位论文答辩终稿归纳'),
    version: '1.0.0',
    persona: 'researcher',
    category: 'creative',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-核心文献库'),
        children: [{ name: t('文献综述') }, { name: t('高引论文') }, { name: t('期刊与会议库') }]
      },
      {
        name: t('02-实验与调研数据'),
        children: [{ name: t('原始数据表') }, { name: t('统计脚本') }, { name: t('数据清洗记录') }]
      },
      {
        name: t('03-论文正文撰写'),
        children: [{ name: t('LaTeX源文件') }, { name: t('插图与图表') }, { name: t('参考文献库') }]
      },
      {
        name: t('04-学术会议与答辩'),
        children: [
          { name: t('开题汇报PPT') },
          { name: t('中期答辩PPT') },
          { name: t('答辩幻灯片') }
        ]
      },
      {
        name: t('05-审稿意见与最终定稿'),
        children: [{ name: t('定稿PDF') }, { name: t('盲审版PDF') }, { name: t('归档说明') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.tex': 0.1818,
      '.bib': 0.1818,
      '.cls': 0.1818,
      '.pdf': 0.0909,
      '.docx': 0.0909,
      '.csl': 0.0909,
      '.pptx': 0.0909,
      '.xlsx': 0.091
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.academic-thesis-exclusive-1',
        type: 'extension',
        value: '.tex',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.academic-thesis-exclusive-2',
        type: 'extension',
        value: '.bib',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.academic-thesis-exclusive-3',
        type: 'extension',
        value: '.cls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.academic-thesis-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.academic-thesis-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.academic-thesis-common-3',
        type: 'extension',
        value: '.csl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.academic-thesis-common-4',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.academic-thesis-common-5',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8, maxDocumentOcrItems: 10, extractPages: 10 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.finance-contract',
    templateId: 'tpl_finance_accounting',
    targetIdentityIds: [
      'id.finance.accountant',
      'id.finance.cashier',
      'id.finance.auditor',
      'id.scene.finance_tax_docs'
    ],
    name: t('企业财务凭证与会计审计管理体系'),
    summary: t('税务月结、发票票据、工资表与年报审计标准化归类'),
    version: '1.0.0',
    persona: 'financial',
    category: 'office',
    naming_pattern: t('[签署双方]_[业务性质]_[标的要点]'),
    naming_template: `[{TAG:${concept('财务类型')}}]{SMART_NAME}_{MOD:YYYY-MM-DD}`,
    preset_directory_tree: [
      {
        name: t('01-原始发票报销'),
        children: [
          { name: t('按月凭证汇总') },
          { name: t('原始发票报销') },
          { name: t('费用报销单') }
        ]
      },
      {
        name: t('02-资金流水与银行对账'),
        children: [
          { name: t('银行对账单明细') },
          { name: t('资金流水') },
          { name: t('银企对账表') }
        ]
      },
      {
        name: t('03-薪酬社保台账'),
        children: [{ name: t('工资发放表') }, { name: t('社保公积金') }, { name: t('个税代扣') }]
      },
      {
        name: t('04-税务申报与税单'),
        children: [{ name: t('纳税申报表') }, { name: t('完税凭证') }, { name: t('税务通知书') }]
      },
      {
        name: t('05-年度审计报告'),
        children: [
          { name: t('经审计正式财报') },
          { name: t('审计底稿') },
          { name: t('审计意见书') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.ofd': 0.2222,
      '.qbo': 0.2222,
      '.xlsx': 0.1111,
      '.xls': 0.1111,
      '.csv': 0.1111,
      '.pdf': 0.1111,
      '.docx': 0.1112
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.finance-contract-exclusive-1',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.finance-contract-exclusive-2',
        type: 'extension',
        value: '.qbo',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.finance-contract-common-1',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.finance-contract-common-2',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.finance-contract-common-3',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.finance-contract-common-4',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.finance-contract-common-5',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.finance-contract-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.finance-contract-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['password_vault_cracker']
  },
  {
    id: 'builtin.workflow.family-household',
    templateId: 'tpl_family_household',
    targetIdentityIds: [
      'id.life.homemaker',
      'id.life.pet_owner',
      'id.life.cooking_foodie',
      'id.life.minimalist',
      'id.life.household_assets',
      'id.scene.personal_photos_album'
    ],
    name: t('家庭数字档案库与房产生活资产管理'),
    summary: t('家庭证件、房产购车合同、家电凭据、保单与健康医疗报告终身归档'),
    version: '1.0.0',
    persona: 'general',
    category: 'entertainment',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-核心身份与证照'),
        children: [
          { name: t('家庭成员电子证件') },
          { name: t('户口与出生证') },
          { name: t('学历与职业资格') }
        ]
      },
      {
        name: t('02-不动产与大件合同'),
        children: [
          { name: t('购房合同与产权证') },
          { name: t('购车合同与行驶证') },
          { name: t('装修合同') }
        ]
      },
      {
        name: t('03-金融保险与保单'),
        children: [
          { name: t('商业保险保单') },
          { name: t('理财与基金合同') },
          { name: t('银行开户资料') }
        ]
      },
      {
        name: t('04-医疗健康档案'),
        children: [
          { name: t('年度体检报告') },
          { name: t('就诊病历') },
          { name: t('处方与检查单') }
        ]
      },
      {
        name: t('05-生活电器与售后'),
        children: [
          { name: t('电子发票') },
          { name: t('保修卡与说明书') },
          { name: t('家电购买凭证') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.jpg': 0.075,
      '.png': 0.075,
      '.pdf': 0.2125,
      '.xlsx': 0.2125,
      '.docx': 0.2125,
      '.mp4': 0.2125
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.family-household-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.family-household-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.family-household-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.family-household-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.family-household-common-5',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.family-household-common-6',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: { maxDocumentOcrItems: 5, extractPages: 5, enableOfficeCover: true },
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'face_recognition_tool',
      'object_detection_pro'
    ]
  },
  {
    id: 'builtin.workflow.newmedia-content',
    templateId: 'tpl_newmedia_content',
    targetIdentityIds: [
      'id.hobby.vlogger',
      'id.ops.newmedia',
      'id.ops.private_domain',
      'id.scene.video_production_clips'
    ],
    name: t('新媒体全渠道内容孵化与宣发工作流'),
    summary: t('从小红书、抖音、公众号到视频号的内容策划、视觉素材与数据复盘'),
    version: '1.0.0',
    persona: 'creator',
    category: 'entertainment',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-选题灵感与策划库'),
        children: [{ name: t('选题灵感库') }, { name: t('选题脚本') }, { name: t('选题排期表') }]
      },
      {
        name: t('02-视觉与配图素材'),
        children: [
          { name: t('封面图素材') },
          { name: t('正文排版模板') },
          { name: t('配图与贴纸') }
        ]
      },
      {
        name: t('03-文案排版定稿'),
        children: [
          { name: t('各平台发布稿') },
          { name: t('发布数据回传') },
          { name: t('爆款文案沉淀') }
        ]
      },
      {
        name: t('04-合作商单与合同'),
        children: [{ name: t('商单合同') }, { name: t('结案报告') }, { name: t('报价与结算单') }]
      },
      {
        name: t('05-数据复盘与报告'),
        children: [
          { name: t('月度流量报表') },
          { name: t('转化漏斗分析') },
          { name: t('竞品对标') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.mp4': 0.3474,
      '.mov': 0.0772,
      '.jpg': 0.1351,
      '.png': 0.1158,
      '.srt': 0.0772,
      '.wav': 0.0579,
      '.mp3': 0.0579,
      '.docx': 0.0386,
      '.psd': 0.0193,
      '.aep': 0.0193,
      '.prproj': 0.0193,
      '.lottie': 0.005,
      '.svg': 0.005,
      '.ai': 0.005,
      '.psb': 0.005,
      '.afphoto': 0.005,
      '.ttf': 0.005,
      '.otf': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.newmedia-content-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-2',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-3',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-4',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-5',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-6',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-7',
        type: 'extension',
        value: '.aep',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-8',
        type: 'extension',
        value: '.prproj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-9',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-10',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-common-11',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-ext-ai',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-ext-psb',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.newmedia-content-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'VIDEO_CREATOR',
    aiOverrides: {
      enableImageOcr: true,
      maxDocumentOcrItems: 3,
      extractPages: 3,
      enableOfficeCover: true
    },
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'face_recognition_tool',
      'object_detection_pro'
    ]
  },
  {
    id: 'builtin.workflow.ecommerce-ops',
    templateId: 'tpl_ecommerce_ops',
    targetIdentityIds: ['id.ops.ecommerce', 'id.ops.cross_border'],
    name: t('电商全平台店铺运营与选品归档'),
    summary: t('电商选品打样、直通车投流物料、商品主图详情页与大促活动复盘'),
    version: '1.0.0',
    persona: 'operator',
    category: 'office',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-选品调研与样品'),
        children: [{ name: t('样品评估表') }, { name: t('供应商档案') }, { name: t('成本核算表') }]
      },
      {
        name: t('02-主图与详情页物料'),
        children: [
          { name: t('主图设计源文件') },
          { name: t('详情页设计稿') },
          { name: t('A/B测试版本') }
        ]
      },
      {
        name: t('03-推广引流与活动申报'),
        children: [{ name: t('关键词库') }, { name: t('投流报表') }, { name: t('活动申报表') }]
      },
      {
        name: t('04-仓储物流与对账'),
        children: [{ name: t('出入库单') }, { name: t('快递对账表') }, { name: t('库存盘点表') }]
      },
      {
        name: t('05-大促复盘与售后'),
        children: [{ name: t('好评维护记录') }, { name: t('客诉分析') }, { name: t('售后处理单') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.xlsx': 0.1434,
      '.csv': 0.1432,
      '.psd': 0.1432,
      '.jpg': 0.1194,
      '.png': 0.1194,
      '.docx': 0.1432,
      '.pdf': 0.1432,
      '.psb': 0.005,
      '.ai': 0.005,
      '.eps': 0.005,
      '.cdr': 0.005,
      '.svg': 0.005,
      '.afdesign': 0.005,
      '.afphoto': 0.005,
      '.ttf': 0.005,
      '.otf': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.ecommerce-ops-common-1',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-common-2',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-common-3',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-common-5',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-common-6',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-psb',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-ai',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-eps',
        type: 'extension',
        value: '.eps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-cdr',
        type: 'extension',
        value: '.cdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-afdesign',
        type: 'extension',
        value: '.afdesign',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ecommerce-ops-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['object_detection_pro']
  },
  {
    id: 'builtin.workflow.game-dev-assets',
    templateId: 'tpl_game_dev_assets',
    targetIdentityIds: ['id.hobby.gamer', 'id.designer.3d'],
    name: t('独立游戏开发与素材资源组织架构'),
    summary: t('覆盖Unity/Unreal/Godot策划案、美术精灵图、音效音频与构建Demo包'),
    version: '1.0.0',
    persona: 'engineer',
    category: 'office',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-游戏设计文档GDD'),
        children: [
          { name: t('世界观设定') },
          { name: t('数值平衡表') },
          { name: t('关卡设计文档') }
        ]
      },
      {
        name: t('02-美术精灵与材质2D-3D'),
        children: [{ name: t('角色模型') }, { name: t('场景与道具贴图') }, { name: t('UI素材') }]
      },
      {
        name: t('03-音频与环境音效Audio'),
        children: [{ name: t('打击音效') }, { name: t('背景音乐BGM') }, { name: t('环境音效') }]
      },
      {
        name: t('04-关卡与原型工程Level'),
        children: [{ name: t('场景文件') }, { name: t('预制体Prefab') }, { name: t('动画控制器') }]
      },
      {
        name: t('05-测试包发布Builds'),
        children: [{ name: t('试玩Demo') }, { name: t('发行安装包') }, { name: t('版本说明') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.unity': 0.1348,
      '.uproject': 0.1348,
      '.blend': 0.1348,
      '.fbx': 0.1348,
      '.png': 0.0673,
      '.tga': 0.0673,
      '.wav': 0.0673,
      '.ogg': 0.0673,
      '.cs': 0.0673,
      '.cpp': 0.0673,
      '.ktx2': 0.003,
      '.dds': 0.003,
      '.lottie': 0.003,
      '.moc3': 0.003,
      '.atlas': 0.003,
      '.ase': 0.003,
      '.aseprite': 0.003,
      '.hdr': 0.003,
      '.exr': 0.003,
      '.glb': 0.003,
      '.gltf': 0.003,
      '.obj': 0.003,
      '.ply': 0.003,
      '.dae': 0.003,
      '.psd': 0.003,
      '.svg': 0.003,
      '.ttf': 0.003,
      '.otf': 0.003,
      '.woff2': 0.003
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.game-dev-assets-exclusive-1',
        type: 'extension',
        value: '.unity',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-exclusive-2',
        type: 'extension',
        value: '.uproject',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-exclusive-3',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-exclusive-4',
        type: 'extension',
        value: '.fbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-common-1',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-common-2',
        type: 'extension',
        value: '.tga',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-common-3',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-common-4',
        type: 'extension',
        value: '.ogg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-common-5',
        type: 'extension',
        value: '.cs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-common-6',
        type: 'extension',
        value: '.cpp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-ktx2',
        type: 'extension',
        value: '.ktx2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-dds',
        type: 'extension',
        value: '.dds',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-moc3',
        type: 'extension',
        value: '.moc3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-atlas',
        type: 'extension',
        value: '.atlas',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-ase',
        type: 'extension',
        value: '.ase',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-aseprite',
        type: 'extension',
        value: '.aseprite',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-hdr',
        type: 'extension',
        value: '.hdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-exr',
        type: 'extension',
        value: '.exr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-glb',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-gltf',
        type: 'extension',
        value: '.gltf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-obj',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-ply',
        type: 'extension',
        value: '.ply',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-dae',
        type: 'extension',
        value: '.dae',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-psd',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-dev-assets-ext-woff2',
        type: 'extension',
        value: '.woff2',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: { videoQuotaMax: 8, audioAnalysisDurationSec: 60 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.cross-border-ops',
    templateId: 'tpl_cross_border_ops',
    targetIdentityIds: [
      'id.ops.ecommerce',
      'id.ops.cross_border',
      'id.ops.sem_seo',
      'id.mgmt.supply_chain'
    ],
    name: t('跨境电商多店铺运营'),
    summary: t('覆盖多语言Listing商品图、头程报关与FBA海外仓单、站外引流推广与退换货核算'),
    version: '1.0.0',
    persona: 'operator',
    category: 'office',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-产品刊登与多语Listing'),
        children: [
          { name: t('主图素材') },
          { name: t('产品视频') },
          { name: t('多语言Listing文案') }
        ]
      },
      {
        name: t('02-海外仓与头程物流'),
        children: [{ name: t('清关报关单') }, { name: t('FBA入仓单') }, { name: t('头程物流跟踪') }]
      },
      {
        name: t('03-站内外营销与广告'),
        children: [{ name: t('红人合作合同') }, { name: t('推广素材') }, { name: t('投放效果表') }]
      },
      {
        name: t('04-订单售后与财务对账'),
        children: [
          { name: t('退换货记录') },
          { name: t('利润核算表') },
          { name: t('多店铺财务汇总') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.xlsx': 0.1875,
      '.csv': 0.1875,
      '.pdf': 0.1875,
      '.docx': 0.1875,
      '.png': 0.125,
      '.jpg': 0.125
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.cross-border-ops-common-1',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-border-ops-common-2',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-border-ops-common-3',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-border-ops-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-border-ops-common-5',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-border-ops-common-6',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['object_detection_pro']
  },
  {
    id: 'builtin.workflow.legal-case-dossier',
    templateId: 'tpl_legal_case_dossier',
    targetIdentityIds: ['id.legal.compliance', 'id.legal.attorney', 'id.legal.ip_agent'],
    name: t('律师诉讼卷宗库'),
    summary: t('按当事人起诉状、原告证据链、庭审笔录、代理词、裁决判决书严谨归类'),
    version: '1.0.0',
    persona: 'legal',
    category: 'office',
    naming_pattern: t('[案件名称]_[当事人]_[文书类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-委托与立案'),
        children: [
          { name: t('委托合同与授权书') },
          { name: t('起诉状与答辩状') },
          { name: t('立案与受理材料') }
        ]
      },
      {
        name: t('02-证据材料'),
        children: [
          { name: t('书证与票据流水') },
          { name: t('鉴定报告与公证') },
          { name: t('证据清单目录') }
        ]
      },
      {
        name: t('03-开庭与代理'),
        children: [
          { name: t('传票与庭审笔录') },
          { name: t('代理词与质证意见') },
          { name: t('律师函与往来函件') }
        ]
      },
      {
        name: t('04-判决与执行'),
        children: [
          { name: t('判决书与裁定书') },
          { name: t('执行申请与进展') },
          { name: t('结案归档清单') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.docx': 0.16,
      '.doc': 0.05,
      '.wps': 0.03,
      '.rtf': 0.01,
      '.txt': 0.01,
      '.pdf': 0.24,
      '.ofd': 0.04,
      '.xlsx': 0.05,
      '.xls': 0.02,
      '.et': 0.01,
      '.csv': 0.01,
      '.jpg': 0.07,
      '.jpeg': 0.03,
      '.png': 0.04,
      '.tif': 0.02,
      '.tiff': 0.01,
      '.heic': 0.01,
      '.mp3': 0.02,
      '.m4a': 0.02,
      '.wav': 0.01,
      '.amr': 0.01,
      '.mp4': 0.03,
      '.mov': 0.01,
      '.avi': 0.01,
      '.eml': 0.02,
      '.msg': 0.01,
      '.zip': 0.02,
      '.rar': 0.02,
      '.7z': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.legal-case-dossier-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-3',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-4',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-5',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-7',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-8',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-9',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-10',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-11',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-12',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-13',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-14',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-15',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-16',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-17',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-18',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-19',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-20',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-21',
        type: 'extension',
        value: '.amr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-22',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-23',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-24',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-25',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-26',
        type: 'extension',
        value: '.msg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-27',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-28',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-common-29',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.legal-case-dossier-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: {
      videoQuotaMax: 24,
      maxDocumentOcrItems: 20,
      extractPages: 15,
      videoAsrDurationSec: 60,
      audioAnalysisDurationSec: 120
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'password_vault_cracker']
  },
  {
    id: 'builtin.workflow.clinical-medical-records',
    templateId: 'tpl_clinical_medical_records',
    targetIdentityIds: ['id.health.doctor', 'id.health.nurse', 'id.health.psychologist'],
    name: t('病历随访与科研档案'),
    summary: t('规范患者化验单影像报告、专病队列随访表、伦理审查批件与SCI论文草稿'),
    version: '1.0.0',
    persona: 'medical',
    category: 'office',
    naming_pattern: t('[患者编号或课题]_[资料类型]_[内容要点]'),
    naming_template: `[{TAG:${concept('文档细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-病历与检查报告'),
        children: [
          { name: t('门诊与住院病历') },
          { name: t('检验化验单') },
          { name: t('影像片子与报告') }
        ]
      },
      {
        name: t('02-患者随访'),
        children: [
          { name: t('随访计划与问卷') },
          { name: t('随访记录') },
          { name: t('联系与提醒记录') }
        ]
      },
      {
        name: t('03-科研课题与伦理'),
        children: [{ name: t('研究方案') }, { name: t('知情同意书') }, { name: t('伦理批件') }]
      },
      {
        name: t('04-统计分析与论文'),
        children: [
          { name: t('数据表与统计结果') },
          { name: t('论文草稿与投稿') },
          { name: t('图表与审稿意见') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.dcm': 0.18,
      '.nii': 0.02,
      '.pdf': 0.19,
      '.docx': 0.11,
      '.doc': 0.03,
      '.xlsx': 0.07,
      '.xls': 0.02,
      '.csv': 0.04,
      '.pptx': 0.03,
      '.jpg': 0.06,
      '.jpeg': 0.02,
      '.png': 0.03,
      '.tif': 0.03,
      '.tiff': 0.01,
      '.bmp': 0.01,
      '.mp4': 0.02,
      '.avi': 0.01,
      '.sav': 0.02,
      '.dta': 0.01,
      '.sas7bdat': 0.01,
      '.rdata': 0.01,
      '.rds': 0.01,
      '.txt': 0.02,
      '.zip': 0.03,
      '.rtf': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.clinical-medical-records-exclusive-1',
        type: 'extension',
        value: '.dcm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-exclusive-2',
        type: 'extension',
        value: '.nii',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-5',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-6',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-7',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-8',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-9',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-10',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-11',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-12',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-13',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-14',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-15',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-exclusive-3',
        type: 'extension',
        value: '.sav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-exclusive-4',
        type: 'extension',
        value: '.dta',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-exclusive-5',
        type: 'extension',
        value: '.sas7bdat',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-exclusive-6',
        type: 'extension',
        value: '.rdata',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-exclusive-7',
        type: 'extension',
        value: '.rds',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-16',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-17',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-common-18',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.clinical-medical-records-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { videoQuotaMax: 24, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.teacher-lesson-prep',
    templateId: 'tpl_teacher_lesson_prep',
    targetIdentityIds: ['id.edu.k12_teacher', 'id.edu.trainer'],
    name: t('老师备课与班级管理'),
    summary: t('包含教学大纲课件PPT、单元试卷与解析、公开课录像、家校互访沟通记录'),
    version: '1.0.0',
    persona: 'teacher',
    category: 'office',
    naming_pattern: t('[学科年级]_[单元或主题]_[资料类型]'),
    naming_template: `[{TAG:${concept('学科领域')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-教案与课件'),
        children: [
          { name: t('教学设计教案') },
          { name: t('上课课件') },
          { name: t('微课与教学视频') }
        ]
      },
      {
        name: t('02-作业与考试'),
        children: [{ name: t('练习题库') }, { name: t('试卷与答案') }, { name: t('成绩统计分析') }]
      },
      {
        name: t('03-班级与学生'),
        children: [
          { name: t('学生名单与档案') },
          { name: t('班会与活动记录') },
          { name: t('家访与家长沟通') }
        ]
      },
      {
        name: t('04-教研与进修'),
        children: [
          { name: t('听课评课记录') },
          { name: t('公开课与课题') },
          { name: t('培训学习笔记') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.pptx': 0.16,
      '.ppt': 0.06,
      '.docx': 0.14,
      '.doc': 0.05,
      '.wps': 0.04,
      '.et': 0.01,
      '.pdf': 0.12,
      '.xlsx': 0.07,
      '.xls': 0.02,
      '.mp4': 0.06,
      '.avi': 0.01,
      '.mov': 0.01,
      '.mp3': 0.03,
      '.wav': 0.01,
      '.m4a': 0.01,
      '.jpg': 0.05,
      '.jpeg': 0.02,
      '.png': 0.04,
      '.gif': 0.01,
      '.txt': 0.01,
      '.xmind': 0.02,
      '.zip': 0.02,
      '.rar': 0.02,
      '.epub': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-1',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-2',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-3',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-4',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-5',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-6',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-8',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-9',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-10',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-11',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-12',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-13',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-14',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-15',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-16',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-17',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-18',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-19',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-20',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-exclusive-1',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-21',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-common-22',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-exclusive-2',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.teacher-lesson-prep-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 32, videoAsrDurationSec: 60, audioAnalysisDurationSec: 120 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.consulting-due-diligence',
    templateId: 'tpl_consulting_due_diligence',
    targetIdentityIds: [
      'id.data.analyst',
      'id.marketing.planner',
      'id.finance.auditor',
      'id.biz.consultant'
    ],
    name: t('商业尽调与咨询报告库'),
    summary: t('涵盖行业宏观研报、标的企业财报梳理、高管专家访谈录音、战略建议汇报底稿'),
    version: '1.0.0',
    persona: 'consultant',
    category: 'office',
    naming_pattern: t('[项目或公司名]_[研究主题]_[资料类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-行业与竞品研究'),
        children: [{ name: t('行业报告') }, { name: t('竞品资料') }, { name: t('政策与宏观资料') }]
      },
      {
        name: t('02-目标公司资料'),
        children: [
          { name: t('财务报表') },
          { name: t('业务与运营数据') },
          { name: t('工商与股权信息') }
        ]
      },
      {
        name: t('03-访谈纪要'),
        children: [
          { name: t('专家访谈') },
          { name: t('管理层与客户访谈') },
          { name: t('访谈录音') }
        ]
      },
      {
        name: t('04-分析与模型'),
        children: [
          { name: t('财务测算模型') },
          { name: t('数据分析底稿') },
          { name: t('估值与测算说明') }
        ]
      },
      {
        name: t('05-汇报与交付'),
        children: [
          { name: t('汇报幻灯片') },
          { name: t('最终报告与建议') },
          { name: t('项目复盘') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.pptx': 0.16,
      '.ppt': 0.04,
      '.xlsx': 0.15,
      '.xls': 0.03,
      '.xlsm': 0.03,
      '.csv': 0.03,
      '.pdf': 0.16,
      '.docx': 0.08,
      '.doc': 0.02,
      '.md': 0.01,
      '.txt': 0.01,
      '.pbix': 0.02,
      '.twbx': 0.01,
      '.xmind': 0.02,
      '.vsdx': 0.01,
      '.mp3': 0.03,
      '.m4a': 0.02,
      '.wav': 0.01,
      '.jpg': 0.03,
      '.jpeg': 0.01,
      '.png': 0.03,
      '.eml': 0.01,
      '.msg': 0.01,
      '.zip': 0.04,
      '.rar': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.consulting-due-diligence-common-1',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-2',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-4',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-5',
        type: 'extension',
        value: '.xlsm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-6',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-8',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-9',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-10',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-11',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-12',
        type: 'extension',
        value: '.pbix',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-exclusive-1',
        type: 'extension',
        value: '.twbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-exclusive-2',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-exclusive-3',
        type: 'extension',
        value: '.vsdx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-13',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-14',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-15',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-16',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-17',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-18',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-19',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-20',
        type: 'extension',
        value: '.msg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-21',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-common-22',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.consulting-due-diligence-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: {
      videoQuotaMax: 8,
      maxDocumentOcrItems: 10,
      extractPages: 10,
      audioAnalysisDurationSec: 120
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'password_vault_cracker']
  },
  {
    id: 'builtin.workflow.architectural-cad-design',
    templateId: 'tpl_architectural_cad_design',
    targetIdentityIds: ['id.designer.industrial', 'id.eng.architect', 'id.eng.civil_engineer'],
    name: t('建筑方案与CAD施工图库'),
    summary: t('组织DWG/DXF总平面图、3D效果图渲染高精位图、结构力学计算书、工程预算清单'),
    version: '1.0.0',
    persona: 'architect',
    category: 'creative',
    naming_pattern: t('[项目名称]_[图纸内容]_[设计阶段]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('01-方案与效果图'),
        children: [
          { name: t('概念草图与手绘') },
          { name: t('效果图与动画') },
          { name: t('方案汇报文本') }
        ]
      },
      {
        name: t('02-施工图纸'),
        children: [
          { name: t('平面立面剖面图') },
          { name: t('节点大样图') },
          { name: t('结构水电暖配合图') }
        ]
      },
      {
        name: t('03-模型与源文件'),
        children: [
          { name: t('三维模型') },
          { name: t('制图源文件') },
          { name: t('模型导出与交换文件') }
        ]
      },
      {
        name: t('04-材料与造价'),
        children: [
          { name: t('材料样板与清单') },
          { name: t('工程量与预算表') },
          { name: t('供应商报价') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.dwg': 0.1885,
      '.dxf': 0.0378,
      '.dwt': 0.0095,
      '.dgn': 0.0095,
      '.rvt': 0.0567,
      '.rfa': 0.0189,
      '.ifc': 0.0189,
      '.skp': 0.0567,
      '.pln': 0.0189,
      '.3dm': 0.0189,
      '.max': 0.0283,
      '.obj': 0.0095,
      '.fbx': 0.0095,
      '.stl': 0.0095,
      '.dae': 0.0095,
      '.pdf': 0.1134,
      '.docx': 0.0378,
      '.doc': 0.0095,
      '.pptx': 0.0283,
      '.xlsx': 0.0378,
      '.xls': 0.0095,
      '.jpg': 0.0567,
      '.jpeg': 0.0189,
      '.png': 0.0378,
      '.tif': 0.0189,
      '.tiff': 0.0095,
      '.psd': 0.0189,
      '.mp4': 0.0095,
      '.zip': 0.0189,
      '.rar': 0.0095,
      '.7z': 0.0095,
      '.igs': 0.005,
      '.iges': 0.005,
      '.step': 0.005,
      '.stp': 0.005,
      '.ply': 0.005,
      '.glb': 0.005,
      '.gltf': 0.005,
      '.3mf': 0.005,
      '.blend': 0.005,
      '.hdr': 0.005,
      '.exr': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-1',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-2',
        type: 'extension',
        value: '.dxf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-3',
        type: 'extension',
        value: '.dwt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-4',
        type: 'extension',
        value: '.dgn',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-5',
        type: 'extension',
        value: '.rvt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-6',
        type: 'extension',
        value: '.rfa',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-7',
        type: 'extension',
        value: '.ifc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-8',
        type: 'extension',
        value: '.skp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-1',
        type: 'extension',
        value: '.pln',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-2',
        type: 'extension',
        value: '.3dm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-9',
        type: 'extension',
        value: '.max',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-10',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-11',
        type: 'extension',
        value: '.fbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-12',
        type: 'extension',
        value: '.stl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-exclusive-13',
        type: 'extension',
        value: '.dae',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-3',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-5',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-6',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-7',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-8',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-9',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-10',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-11',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-12',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-13',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-14-psd',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-14',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-15',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-16',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-common-17',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-igs',
        type: 'extension',
        value: '.igs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-iges',
        type: 'extension',
        value: '.iges',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-step',
        type: 'extension',
        value: '.step',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-stp',
        type: 'extension',
        value: '.stp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-ply',
        type: 'extension',
        value: '.ply',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-glb',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-gltf',
        type: 'extension',
        value: '.gltf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-3mf',
        type: 'extension',
        value: '.3mf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-blend',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-hdr',
        type: 'extension',
        value: '.hdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ext-exr',
        type: 'extension',
        value: '.exr',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-14',
        type: 'extension',
        value: '.sv$',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-15',
        type: 'extension',
        value: '.ac$',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-16',
        type: 'extension',
        value: '.dwl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.architectural-cad-design-ignore-17',
        type: 'extension',
        value: '.dwl2',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: {
      enableImageOcr: true,
      maxDocumentOcrItems: 3,
      extractPages: 5,
      enableOfficeCover: true,
      videoQuotaMax: 24,
      videoAsrDurationSec: 30
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.writing-publishing-pipeline',
    templateId: 'tpl_writing_publishing_pipeline',
    targetIdentityIds: ['id.ops.newmedia', 'id.creator.freelance', 'id.creator.writer'],
    name: t('小说创作与出版档案'),
    summary: t('世界观大纲设定、角色小传关系图、分卷正文草稿、采风摄影资料与出版审校意见'),
    version: '1.0.0',
    persona: 'writer',
    category: 'entertainment',
    naming_pattern: t('[作品名]_[卷次章节]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{MOD:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-设定与大纲'),
        children: [
          { name: t('世界观设定') },
          { name: t('人物小传与关系') },
          { name: t('大纲与分卷梗概') }
        ]
      },
      {
        name: t('02-正文章节'),
        children: [{ name: t('草稿') }, { name: t('修改稿') }, { name: t('定稿') }]
      },
      {
        name: t('03-素材与灵感'),
        children: [{ name: t('采风资料') }, { name: t('灵感随笔') }, { name: t('参考书目与剪报') }]
      },
      {
        name: t('04-投稿与出版'),
        children: [
          { name: t('投稿信与版权合同') },
          { name: t('编辑审校意见') },
          { name: t('封面与成书文件') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.docx': 0.24,
      '.doc': 0.06,
      '.txt': 0.14,
      '.md': 0.1,
      '.rtf': 0.02,
      '.wps': 0.04,
      '.odt': 0.02,
      '.scrivx': 0.02,
      '.pdf': 0.08,
      '.epub': 0.03,
      '.mobi': 0.01,
      '.azw3': 0.01,
      '.jpg': 0.04,
      '.jpeg': 0.02,
      '.png': 0.04,
      '.psd': 0.01,
      '.xmind': 0.02,
      '.mp3': 0.01,
      '.zip': 0.06,
      '.rar': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-3',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-4',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-5',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-6',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-7',
        type: 'extension',
        value: '.odt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-exclusive-1',
        type: 'extension',
        value: '.scrivx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-8',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-9',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-10',
        type: 'extension',
        value: '.mobi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-exclusive-2',
        type: 'extension',
        value: '.azw3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-11',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-12',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-13',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-13-psd',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-exclusive-4',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-14',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-15',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-common-16',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.writing-publishing-pipeline-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8, extractPages: 10, audioAnalysisDurationSec: 90 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.wellness-health-portfolio',
    templateId: 'tpl_wellness_health_portfolio',
    targetIdentityIds: [
      'id.life.fitness',
      'id.health.nurse',
      'id.health.psychologist',
      'id.health.nutritionist'
    ],
    name: t('健康管理与营养调理档案'),
    summary: t('记录来访者心理评估量表、定制膳食热量食谱、运动心率日志与复盘调理方案'),
    version: '1.0.0',
    persona: 'medical',
    category: 'entertainment',
    naming_pattern: t('[客户编号]_[档案内容]_[调理阶段]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-健康档案与评估'),
        children: [
          { name: t('基本信息与知情同意') },
          { name: t('体检报告') },
          { name: t('身心状态评估表') }
        ]
      },
      {
        name: t('02-饮食与营养方案'),
        children: [
          { name: t('每日食谱') },
          { name: t('热量与营养计算') },
          { name: t('饮食打卡照片') }
        ]
      },
      {
        name: t('03-运动与身体记录'),
        children: [
          { name: t('运动打卡') },
          { name: t('体重体脂记录') },
          { name: t('睡眠与心率记录') }
        ]
      },
      {
        name: t('04-阶段总结与回访'),
        children: [{ name: t('效果对比') }, { name: t('回访记录') }, { name: t('下一阶段计划') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.22,
      '.docx': 0.12,
      '.doc': 0.03,
      '.xlsx': 0.12,
      '.xls': 0.03,
      '.csv': 0.05,
      '.xml': 0.02,
      '.json': 0.02,
      '.gpx': 0.02,
      '.fit': 0.02,
      '.tcx': 0.01,
      '.jpg': 0.1,
      '.jpeg': 0.04,
      '.png': 0.06,
      '.heic': 0.03,
      '.mp4': 0.03,
      '.mov': 0.01,
      '.txt': 0.02,
      '.zip': 0.05
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-5',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-6',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-7',
        type: 'extension',
        value: '.xml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-8',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-exclusive-1',
        type: 'extension',
        value: '.gpx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-exclusive-2',
        type: 'extension',
        value: '.fit',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-exclusive-3',
        type: 'extension',
        value: '.tcx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-9',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-10',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-11',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-12',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-13',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-14',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-15',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-common-16',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wellness-health-portfolio-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { maxDocumentOcrItems: 10, extractPages: 5, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.pm-product-workflow',
    templateId: 'tpl_pm_product_workflow',
    targetIdentityIds: ['id.pm.product', 'id.researcher.ux'],
    name: t('产品经理需求与PRD文档库'),
    summary: t(
      '覆盖产品愿景规划、PRD功能规格书、原型与交互设计、用户调研反馈与敏捷迭代交付的端到端管理架构'
    ),
    version: '1.0.0',
    persona: 'product',
    category: 'office',
    naming_pattern: t('[产品或模块]_[功能主题]_[文档类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('01-产品规划'),
        children: [
          { name: t('产品愿景与路线图') },
          { name: t('竞品分析') },
          { name: t('商业测算') }
        ]
      },
      {
        name: t('02-用户研究与数据'),
        children: [
          { name: t('用户访谈与问卷') },
          { name: t('数据指标与看板') },
          { name: t('用户反馈汇总') }
        ]
      },
      {
        name: t('03-需求文档'),
        children: [
          { name: t('功能清单与版本计划') },
          { name: t('详细需求文档') },
          { name: t('需求评审记录') }
        ]
      },
      {
        name: t('04-原型与流程'),
        children: [{ name: t('原型草图') }, { name: t('业务流程图') }, { name: t('交互说明') }]
      },
      {
        name: t('05-迭代与上线'),
        children: [{ name: t('迭代排期') }, { name: t('上线公告') }, { name: t('迭代复盘') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.rp': 0.0975,
      '.xmind': 0.078,
      '.vsdx': 0.039,
      '.drawio': 0.0293,
      '.fig': 0.0585,
      '.docx': 0.1361,
      '.doc': 0.0293,
      '.md': 0.0585,
      '.txt': 0.0098,
      '.pdf': 0.0975,
      '.xlsx': 0.0683,
      '.xls': 0.0195,
      '.csv': 0.0195,
      '.pptx': 0.0585,
      '.ppt': 0.0195,
      '.png': 0.0585,
      '.jpg': 0.0293,
      '.jpeg': 0.0098,
      '.html': 0.0195,
      '.mp4': 0.0098,
      '.zip': 0.0293,
      '.excalidraw': 0.005,
      '.sketch': 0.005,
      '.xd': 0.005,
      '.svg': 0.005,
      '.lottie': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.pm-product-workflow-exclusive-1',
        type: 'extension',
        value: '.rp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-exclusive-2',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-exclusive-3',
        type: 'extension',
        value: '.vsdx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-exclusive-4',
        type: 'extension',
        value: '.drawio',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-17',
        type: 'extension',
        value: '.fig',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-3',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-4',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-5',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-6',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-7',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-8',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-9',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-10',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-11',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-12',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-13',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-14',
        type: 'extension',
        value: '.html',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-15',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-common-16',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ext-excalidraw',
        type: 'extension',
        value: '.excalidraw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ext-sketch',
        type: 'extension',
        value: '.sketch',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ext-xd',
        type: 'extension',
        value: '.xd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pm-product-workflow-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.data-science-analytics',
    templateId: 'tpl_data_science_analytics',
    targetIdentityIds: ['id.data.analyst', 'id.dev.ai_ml'],
    name: t('数据分析与建模项目库'),
    summary: t(
      '遵循CRISP-DM工业标准的数据挖掘与商业智能架构 (原始数据、特征清洗、Notebook实验、模型沉淀与BI看板)'
    ),
    version: '1.0.0',
    persona: 'data_scientist',
    category: 'office',
    naming_pattern: t('[项目或数据集]_[分析步骤]_[产出类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{MOD:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-原始数据'),
        children: [
          { name: t('数据库导出与SQL') },
          { name: t('接口与爬虫数据') },
          { name: t('原始表格文件') }
        ]
      },
      {
        name: t('02-数据清洗与加工'),
        children: [
          { name: t('清洗脚本') },
          { name: t('加工后的数据表') },
          { name: t('数据字典与说明') }
        ]
      },
      {
        name: t('03-探索分析'),
        children: [{ name: t('分析笔记本') }, { name: t('统计检验结果') }, { name: t('探索图表') }]
      },
      {
        name: t('04-建模与评估'),
        children: [
          { name: t('训练脚本与模型文件') },
          { name: t('评估指标与曲线') },
          { name: t('模型说明文档') }
        ]
      },
      {
        name: t('05-看板与汇报'),
        children: [{ name: t('看板工程文件') }, { name: t('分析报告') }, { name: t('汇报幻灯片') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.ipynb': 0.09,
      '.py': 0.09,
      '.r': 0.02,
      '.rmd': 0.01,
      '.sql': 0.06,
      '.csv': 0.09,
      '.tsv': 0.02,
      '.json': 0.04,
      '.jsonl': 0.02,
      '.parquet': 0.04,
      '.feather': 0.01,
      '.orc': 0.01,
      '.avro': 0.01,
      '.xlsx': 0.05,
      '.xls': 0.01,
      '.h5': 0.02,
      '.hdf5': 0.01,
      '.pkl': 0.02,
      '.joblib': 0.01,
      '.pt': 0.02,
      '.pth': 0.01,
      '.onnx': 0.01,
      '.pb': 0.01,
      '.sqlite': 0.02,
      '.db': 0.01,
      '.duckdb': 0.01,
      '.pbix': 0.03,
      '.twb': 0.01,
      '.twbx': 0.02,
      '.html': 0.02,
      '.pdf': 0.03,
      '.pptx': 0.02,
      '.md': 0.02,
      '.txt': 0.01,
      '.png': 0.03,
      '.svg': 0.01,
      '.jpg': 0.01,
      '.zip': 0.03,
      '.gz': 0.02,
      '.yaml': 0.01,
      '.yml': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-1',
        type: 'extension',
        value: '.ipynb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-1',
        type: 'extension',
        value: '.py',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-2',
        type: 'extension',
        value: '.r',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-2',
        type: 'extension',
        value: '.rmd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-3',
        type: 'extension',
        value: '.sql',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-4',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-5',
        type: 'extension',
        value: '.tsv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-6',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-7',
        type: 'extension',
        value: '.jsonl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-3',
        type: 'extension',
        value: '.parquet',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-4',
        type: 'extension',
        value: '.feather',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-5',
        type: 'extension',
        value: '.orc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-6',
        type: 'extension',
        value: '.avro',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-8',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-9',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-7',
        type: 'extension',
        value: '.h5',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-8',
        type: 'extension',
        value: '.hdf5',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-9',
        type: 'extension',
        value: '.pkl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-10',
        type: 'extension',
        value: '.joblib',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-11',
        type: 'extension',
        value: '.pt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-12',
        type: 'extension',
        value: '.pth',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-13',
        type: 'extension',
        value: '.onnx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-14',
        type: 'extension',
        value: '.pb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-10',
        type: 'extension',
        value: '.sqlite',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-11',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-15',
        type: 'extension',
        value: '.duckdb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-16',
        type: 'extension',
        value: '.pbix',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-17',
        type: 'extension',
        value: '.twb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-exclusive-18',
        type: 'extension',
        value: '.twbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-12',
        type: 'extension',
        value: '.html',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-13',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-14',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-15',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-16',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-17',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-18',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-19',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-20',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-21',
        type: 'extension',
        value: '.gz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-22',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-common-23',
        type: 'extension',
        value: '.yml',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.data-science-analytics-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-14',
        type: 'extension',
        value: '.pyc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.data-science-analytics-ignore-15',
        type: 'extension',
        value: '.pyo',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'CODE_DEVOPS',
    aiOverrides: { enableOfficeCover: true, extractPages: 3 },
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.qa-testing-lifecycle',
    templateId: 'tpl_qa_testing_lifecycle',
    targetIdentityIds: ['id.qa.tester'],
    name: t('软件测试与缺陷档案库'),
    summary: t(
      '涵盖测试策略大纲、手工与自动化测试用例集、缺陷Bug复现与排查日志、性能压测指标及版本准出报告'
    ),
    version: '1.0.0',
    persona: 'qa',
    category: 'office',
    naming_pattern: t('[产品版本]_[测试模块]_[记录类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{MOD:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-测试计划'),
        children: [
          { name: t('测试范围与计划') },
          { name: t('环境与配置清单') },
          { name: t('测试进度表') }
        ]
      },
      {
        name: t('02-测试用例与脚本'),
        children: [
          { name: t('功能测试用例') },
          { name: t('自动化测试脚本') },
          { name: t('接口测试集合') }
        ]
      },
      {
        name: t('03-缺陷记录'),
        children: [
          { name: t('缺陷清单') },
          { name: t('复现截图与录屏') },
          { name: t('日志与抓包文件') }
        ]
      },
      {
        name: t('04-性能与安全测试'),
        children: [
          { name: t('压测脚本与结果') },
          { name: t('安全测试报告') },
          { name: t('弱网与兼容测试') }
        ]
      },
      {
        name: t('05-测试报告与发布'),
        children: [
          { name: t('版本测试报告') },
          { name: t('上线检查与复盘') },
          { name: t('遗留问题清单') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.xlsx': 0.12,
      '.xls': 0.03,
      '.csv': 0.03,
      '.docx': 0.08,
      '.doc': 0.02,
      '.pdf': 0.06,
      '.md': 0.03,
      '.txt': 0.02,
      '.xmind': 0.04,
      '.json': 0.04,
      '.xml': 0.02,
      '.yaml': 0.03,
      '.yml': 0.01,
      '.jmx': 0.02,
      '.har': 0.02,
      '.pcap': 0.01,
      '.pcapng': 0.01,
      '.log': 0.06,
      '.py': 0.04,
      '.js': 0.02,
      '.ts': 0.01,
      '.java': 0.01,
      '.feature': 0.01,
      '.robot': 0.01,
      '.side': 0.01,
      '.trx': 0.01,
      '.html': 0.03,
      '.png': 0.08,
      '.jpg': 0.03,
      '.jpeg': 0.01,
      '.gif': 0.01,
      '.mp4': 0.03,
      '.webm': 0.01,
      '.mov': 0.01,
      '.zip': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-1',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-2',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-3',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-5',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-7',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-8',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-1',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-9',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-10',
        type: 'extension',
        value: '.xml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-11',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-12',
        type: 'extension',
        value: '.yml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-13',
        type: 'extension',
        value: '.jmx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-2',
        type: 'extension',
        value: '.har',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-3',
        type: 'extension',
        value: '.pcap',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-4',
        type: 'extension',
        value: '.pcapng',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-14',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-15',
        type: 'extension',
        value: '.py',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-16',
        type: 'extension',
        value: '.js',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-17',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-18',
        type: 'extension',
        value: '.java',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-5',
        type: 'extension',
        value: '.feature',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-6',
        type: 'extension',
        value: '.robot',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-7',
        type: 'extension',
        value: '.side',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-exclusive-8',
        type: 'extension',
        value: '.trx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-19',
        type: 'extension',
        value: '.html',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-20',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-21',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-22',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-23',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-24',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-25',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-26',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-common-27',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-6',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-7',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-8',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-9',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-10',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-11',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-12',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-13',
        type: 'extension',
        value: '.apk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-14',
        type: 'extension',
        value: '.ipa',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-lifecycle-ignore-15',
        type: 'extension',
        value: '.pyc',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: {
      ocrModelSize: 'small',
      enableOfficeCover: false,
      videoQuotaMax: 24,
      videoAsrDurationSec: 30
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.sales-pipeline-crm',
    templateId: 'tpl_sales_pipeline_crm',
    targetIdentityIds: ['id.sales.bd'],
    name: t('销售客户与商机跟进档案'),
    summary: t(
      '覆盖销售全漏斗生命周期：潜客线索挖掘、客户画像与拜访纪要、商业方案报价、招投标资质文件、签约合同与发票回款对账'
    ),
    version: '1.0.0',
    persona: 'sales',
    category: 'office',
    naming_pattern: t('[客户名称]_[商机或项目]_[资料类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-客户与商机'),
        children: [
          { name: t('客户名单与联系方式') },
          { name: t('拜访与沟通记录') },
          { name: t('商机进展表') }
        ]
      },
      {
        name: t('02-方案与报价'),
        children: [
          { name: t('产品介绍幻灯片') },
          { name: t('方案与报价单') },
          { name: t('成本核算表') }
        ]
      },
      {
        name: t('03-投标资料'),
        children: [
          { name: t('公司资质与案例') },
          { name: t('标书文件') },
          { name: t('投标结果记录') }
        ]
      },
      {
        name: t('04-合同签署'),
        children: [
          { name: t('合同草案与审核版') },
          { name: t('盖章合同扫描件') },
          { name: t('合同台账') }
        ]
      },
      {
        name: t('05-回款与客户维护'),
        children: [
          { name: t('发票与回款凭证') },
          { name: t('对账单') },
          { name: t('回访与续约记录') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.xlsx': 0.14,
      '.xls': 0.03,
      '.et': 0.02,
      '.csv': 0.03,
      '.docx': 0.12,
      '.doc': 0.03,
      '.wps': 0.03,
      '.pdf': 0.16,
      '.ofd': 0.04,
      '.pptx': 0.1,
      '.ppt': 0.03,
      '.vcf': 0.02,
      '.jpg': 0.05,
      '.jpeg': 0.02,
      '.png': 0.04,
      '.eml': 0.02,
      '.msg': 0.01,
      '.mp3': 0.02,
      '.m4a': 0.01,
      '.txt': 0.01,
      '.zip': 0.04,
      '.rar': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-1',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-2',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-3',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-4',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-5',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-6',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-7',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-8',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-exclusive-1',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-9',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-10',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-11',
        type: 'extension',
        value: '.vcf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-12',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-13',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-14',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-15',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-16',
        type: 'extension',
        value: '.msg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-17',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-18',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-19',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-20',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-common-21',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.sales-pipeline-crm-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: {
      maxDocumentOcrItems: 10,
      extractPages: 5,
      videoQuotaMax: 8,
      audioAnalysisDurationSec: 120
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'password_vault_cracker']
  },
  {
    id: 'builtin.workflow.hr-people-operations',
    templateId: 'tpl_hr_people_operations',
    targetIdentityIds: ['id.hr.admin', 'id.hr.recruiter'],
    name: t('人事管理与员工档案'),
    summary: t(
      '人力资源经典模块全覆盖：组织架构与岗位JD、招聘简历与面试评估、入转调离手续合规、薪酬绩效考核、员工培训与企业文化'
    ),
    version: '1.0.0',
    persona: 'hr',
    category: 'office',
    naming_pattern: t('[部门或姓名]_[人事事项]_[资料类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-组织与岗位'),
        children: [
          { name: t('组织架构图') },
          { name: t('岗位说明书') },
          { name: t('编制与人力预算') }
        ]
      },
      {
        name: t('02-招聘'),
        children: [{ name: t('简历库') }, { name: t('面试评估') }, { name: t('录用通知') }]
      },
      {
        name: t('03-员工档案'),
        children: [
          { name: t('入职材料与劳动合同') },
          { name: t('转正调岗记录') },
          { name: t('离职材料') }
        ]
      },
      {
        name: t('04-考勤与薪酬'),
        children: [
          { name: t('考勤汇总') },
          { name: t('工资与社保表') },
          { name: t('绩效考核结果') }
        ]
      },
      {
        name: t('05-培训与员工活动'),
        children: [
          { name: t('培训课件') },
          { name: t('培训记录与考核') },
          { name: t('团建与关怀活动') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.docx': 0.16,
      '.doc': 0.04,
      '.wps': 0.03,
      '.pdf': 0.18,
      '.ofd': 0.04,
      '.xlsx': 0.14,
      '.xls': 0.03,
      '.et': 0.02,
      '.csv': 0.02,
      '.pptx': 0.06,
      '.ppt': 0.02,
      '.jpg': 0.06,
      '.jpeg': 0.02,
      '.png': 0.04,
      '.heic': 0.01,
      '.zip': 0.04,
      '.rar': 0.02,
      '.eml': 0.02,
      '.msg': 0.01,
      '.txt': 0.01,
      '.mp4': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.hr-people-operations-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-3',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-4',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-exclusive-1',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-5',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-6',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-7',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-8',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-9',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-10',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-11',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-12',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-13',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-14',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-15',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-16',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-17',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-18',
        type: 'extension',
        value: '.msg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-19',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-common-20',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.hr-people-operations-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.hr-people-operations-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { maxDocumentOcrItems: 10, extractPages: 5, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'password_vault_cracker']
  },
  {
    id: 'builtin.workflow.marketing-campaign-imc',
    templateId: 'tpl_marketing_campaign_imc',
    targetIdentityIds: ['id.marketing.planner', 'id.ops.private_domain', 'id.ops.sem_seo'],
    name: t('品牌营销与活动策划全案'),
    summary: t(
      '4A与互联网品牌营销全流程：行业竞品调研、整合营销全案、创意文案与宣发物料、KOL与渠道媒介排期、活动ROI结案'
    ),
    version: '1.0.0',
    persona: 'marketer',
    category: 'office',
    naming_pattern: t('[品牌或活动]_[内容主题]_[物料类型]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-市场与品牌定位'),
        children: [
          { name: t('行业与竞品分析') },
          { name: t('目标人群画像') },
          { name: t('品牌主张与定位说明') }
        ]
      },
      {
        name: t('02-活动策划方案'),
        children: [
          { name: t('活动主方案') },
          { name: t('排期与分工表') },
          { name: t('活动预算表') }
        ]
      },
      {
        name: t('03-创意与物料'),
        children: [{ name: t('文案与脚本') }, { name: t('主视觉与海报') }, { name: t('宣传视频') }]
      },
      {
        name: t('04-投放与达人合作'),
        children: [
          { name: t('达人名单与报价') },
          { name: t('媒介投放排期') },
          { name: t('合作合同与结算') }
        ]
      },
      {
        name: t('05-数据与复盘'),
        children: [
          { name: t('投放数据报表') },
          { name: t('转化数据明细') },
          { name: t('结案复盘报告') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.pptx': 0.1222,
      '.ppt': 0.0282,
      '.pdf': 0.094,
      '.docx': 0.0658,
      '.doc': 0.0188,
      '.xlsx': 0.0564,
      '.xls': 0.0188,
      '.csv': 0.0188,
      '.psd': 0.047,
      '.ai': 0.0282,
      '.eps': 0.0094,
      '.cdr': 0.0094,
      '.indd': 0.0094,
      '.svg': 0.0188,
      '.jpg': 0.0752,
      '.jpeg': 0.0282,
      '.png': 0.0564,
      '.gif': 0.0094,
      '.webp': 0.0094,
      '.tif': 0.0188,
      '.tiff': 0.0094,
      '.mp4': 0.0564,
      '.mov': 0.0188,
      '.avi': 0.0094,
      '.aep': 0.0094,
      '.prproj': 0.0094,
      '.mp3': 0.0094,
      '.wav': 0.0094,
      '.txt': 0.0094,
      '.zip': 0.0282,
      '.rar': 0.0188,
      '.7z': 0.0094,
      '.psb': 0.005,
      '.idml': 0.005,
      '.af': 0.005,
      '.afdesign': 0.005,
      '.afphoto': 0.005,
      '.afpub': 0.005,
      '.fig': 0.005,
      '.sketch': 0.005,
      '.lottie': 0.005,
      '.ttf': 0.005,
      '.otf': 0.005,
      '.woff2': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-1',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-2',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-3',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-5',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-6',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-7',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-8',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-9',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-10',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-exclusive-1',
        type: 'extension',
        value: '.eps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-28',
        type: 'extension',
        value: '.cdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-29',
        type: 'extension',
        value: '.indd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-11',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-12',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-13',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-14',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-15',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-16',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-17',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-18',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-19',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-20',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-21',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-30',
        type: 'extension',
        value: '.aep',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-31',
        type: 'extension',
        value: '.prproj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-22',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-23',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-24',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-25',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-26',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-common-27',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-psb',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-idml',
        type: 'extension',
        value: '.idml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-af',
        type: 'extension',
        value: '.af',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-afdesign',
        type: 'extension',
        value: '.afdesign',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-afpub',
        type: 'extension',
        value: '.afpub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-fig',
        type: 'extension',
        value: '.fig',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-sketch',
        type: 'extension',
        value: '.sketch',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ext-woff2',
        type: 'extension',
        value: '.woff2',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.marketing-campaign-imc-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 40, videoAsrDurationSec: 60, audioAnalysisDurationSec: 90 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.corporate-legal-compliance',
    templateId: 'tpl_corporate_legal_compliance',
    targetIdentityIds: ['id.legal.compliance', 'id.legal.ip_agent'],
    name: t('企业法务与知识产权档案'),
    summary: t(
      '专为公司法务打造的合同全生命周期管理、合规制度审查、知识产权商标专利布局与法律纠纷争议处理体系'
    ),
    version: '1.0.0',
    persona: 'legal',
    category: 'office',
    naming_pattern: t('[事项名称]_[对方公司]_[文件类型]'),
    naming_template: `[{TAG:${concept('合同票据细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-合同审查'),
        children: [
          { name: t('待审合同') },
          { name: t('修改留痕与审查意见') },
          { name: t('合同台账') }
        ]
      },
      {
        name: t('02-合同范本库'),
        children: [
          { name: t('常用业务范本') },
          { name: t('保密与合作协议范本') },
          { name: t('范本使用说明') }
        ]
      },
      {
        name: t('03-公司制度与合规'),
        children: [
          { name: t('员工手册与规章制度') },
          { name: t('数据与隐私合规评估') },
          { name: t('合规培训材料') }
        ]
      },
      {
        name: t('04-知识产权'),
        children: [
          { name: t('商标与软著申请') },
          { name: t('专利文件') },
          { name: t('维权与存证证据') }
        ]
      },
      {
        name: t('05-纠纷与诉讼'),
        children: [
          { name: t('律师函与应诉文书') },
          { name: t('判决与和解协议') },
          { name: t('案件进展记录') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.docx': 0.22,
      '.doc': 0.06,
      '.wps': 0.04,
      '.rtf': 0.01,
      '.txt': 0.01,
      '.pdf': 0.23,
      '.ofd': 0.04,
      '.xlsx': 0.06,
      '.xls': 0.02,
      '.et': 0.01,
      '.csv': 0.01,
      '.pptx': 0.02,
      '.jpg': 0.05,
      '.jpeg': 0.02,
      '.png': 0.04,
      '.tif': 0.02,
      '.tiff': 0.01,
      '.heic': 0.01,
      '.mp3': 0.01,
      '.m4a': 0.01,
      '.eml': 0.02,
      '.msg': 0.01,
      '.zip': 0.04,
      '.rar': 0.02,
      '.7z': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-3',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-4',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-5',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-7',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-8',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-9',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-10',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-11',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-12',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-13',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-14',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-15',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-16',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-17',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-18',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-19',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-20',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-21',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-22',
        type: 'extension',
        value: '.msg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-23',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-24',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-common-25',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-9',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-10',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-11',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-12',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.corporate-legal-compliance-ignore-13',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: {
      maxDocumentOcrItems: 20,
      extractPages: 15,
      videoQuotaMax: 8,
      audioAnalysisDurationSec: 120
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'password_vault_cracker']
  },
  {
    id: 'builtin.workflow.embedded-iot-firmware',
    templateId: 'tpl_embedded_iot_firmware',
    targetIdentityIds: ['id.dev.embedded'],
    name: t('嵌入式与物联网开发库'),
    summary: t(
      '软硬件协同开发工业标准：硬件原理图PCB与BOM、底层BSP驱动与SDK、RTOS固件源码、通信协议抓包与量产固件烧录包'
    ),
    version: '1.0.0',
    persona: 'engineer',
    category: 'office',
    naming_pattern: t('[项目板卡]_[功能模块]_[文件内容]'),
    naming_template: `[{TAG:${concept('源代码细分')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('01-硬件设计'),
        children: [{ name: t('原理图与PCB工程') }, { name: t('芯片手册与物料清单') }]
      },
      {
        name: t('02-芯片资料与驱动'),
        children: [{ name: t('原厂SDK与固件库') }, { name: t('传感器与外设驱动') }]
      },
      {
        name: t('03-固件源码'),
        children: [
          { name: t('主控逻辑与核心算法') },
          { name: t('通信协议代码') },
          { name: t('工程配置与编译脚本') }
        ]
      },
      {
        name: t('04-联调与测试'),
        children: [{ name: t('串口调试与抓包记录') }, { name: t('环境与可靠性测试报告') }]
      },
      {
        name: t('05-量产与交付'),
        children: [{ name: t('量产固件烧录包') }, { name: t('烧录说明与产测指导') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.c': 0.12,
      '.h': 0.1,
      '.cpp': 0.06,
      '.hpp': 0.04,
      '.s': 0.02,
      '.asm': 0.01,
      '.ld': 0.02,
      '.dts': 0.02,
      '.dtsi': 0.01,
      '.hex': 0.06,
      '.bin': 0.06,
      '.elf': 0.04,
      '.axf': 0.02,
      '.map': 0.02,
      '.ioc': 0.02,
      '.uvprojx': 0.02,
      '.ino': 0.02,
      '.kicad_pcb': 0.03,
      '.kicad_sch': 0.03,
      '.schdoc': 0.02,
      '.pcbdoc': 0.02,
      '.gbr': 0.02,
      '.drl': 0.01,
      '.vcd': 0.01,
      '.logicdata': 0.01,
      '.csv': 0.02,
      '.txt': 0.03,
      '.pdf': 0.07,
      '.xlsx': 0.03,
      '.md': 0.02,
      '.zip': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-1',
        type: 'extension',
        value: '.c',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-2',
        type: 'extension',
        value: '.h',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-3',
        type: 'extension',
        value: '.cpp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-4',
        type: 'extension',
        value: '.hpp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-5',
        type: 'extension',
        value: '.s',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-1',
        type: 'extension',
        value: '.asm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-6',
        type: 'extension',
        value: '.ld',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-2',
        type: 'extension',
        value: '.dts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-3',
        type: 'extension',
        value: '.dtsi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-4',
        type: 'extension',
        value: '.hex',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-5',
        type: 'extension',
        value: '.bin',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-6',
        type: 'extension',
        value: '.elf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-7',
        type: 'extension',
        value: '.axf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-8',
        type: 'extension',
        value: '.map',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-9',
        type: 'extension',
        value: '.ioc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-10',
        type: 'extension',
        value: '.uvprojx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-11',
        type: 'extension',
        value: '.ino',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-12',
        type: 'extension',
        value: '.kicad_pcb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-13',
        type: 'extension',
        value: '.kicad_sch',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-14',
        type: 'extension',
        value: '.schdoc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-15',
        type: 'extension',
        value: '.pcbdoc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-16',
        type: 'extension',
        value: '.gbr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-17',
        type: 'extension',
        value: '.drl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-18',
        type: 'extension',
        value: '.vcd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-exclusive-19',
        type: 'extension',
        value: '.logicdata',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-7',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-8',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-9',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-10',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-11',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-common-12',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.embedded-iot-firmware-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-ignore-5',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-ignore-6',
        type: 'extension',
        value: '.o',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-ignore-7',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-ignore-8',
        type: 'extension',
        value: '.d',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.embedded-iot-firmware-ignore-9',
        type: 'extension',
        value: '.pyc',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'CODE_DEVOPS',
    aiOverrides: { extractPages: 3 },
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.creative-assets',
    templateId: 'tpl_3d_cg_animation',
    targetIdentityIds: ['id.designer.3d', 'id.designer.industrial'],
    name: t('三维建模与动画渲染库'),
    summary: t(
      '专业CG视觉制作管线：概念原画参考、高低模模型工程(Blender/C4D/Maya)、材质贴图与PBR纹理、骨骼动画与高画质成片渲染'
    ),
    version: '1.0.0',
    persona: 'modeler',
    category: 'creative',
    naming_pattern: t('[资产类型]_[模型主体]_[精度档位]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('01-参考与设定'),
        children: [{ name: t('灵感图与情绪板') }, { name: t('原画三视图与尺寸标注') }]
      },
      {
        name: t('02-模型工程'),
        children: [
          { name: t('高模雕刻源文件') },
          { name: t('低模与UV拆分') },
          { name: t('通用模型交换文件') }
        ]
      },
      {
        name: t('03-材质与贴图'),
        children: [{ name: t('材质绘制工程') }, { name: t('贴图成品集') }]
      },
      {
        name: t('04-绑定与动画'),
        children: [{ name: t('骨骼绑定工程') }, { name: t('动画与布料毛发模拟') }]
      },
      {
        name: t('05-渲染与成片'),
        children: [{ name: t('分层渲染序列') }, { name: t('合成调色与最终成片') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.blend': 0.0948,
      '.c4d': 0.0573,
      '.max': 0.0573,
      '.ma': 0.0382,
      '.mb': 0.0287,
      '.zpr': 0.0382,
      '.ztl': 0.0287,
      '.hip': 0.0191,
      '.spp': 0.0382,
      '.sbsar': 0.0096,
      '.obj': 0.0478,
      '.mtl': 0.0096,
      '.fbx': 0.0764,
      '.gltf': 0.0191,
      '.glb': 0.0287,
      '.usd': 0.0191,
      '.usdz': 0.0096,
      '.abc': 0.0191,
      '.dae': 0.0096,
      '.stl': 0.0191,
      '.exr': 0.0382,
      '.hdr': 0.0191,
      '.tif': 0.0191,
      '.tiff': 0.0096,
      '.png': 0.0478,
      '.jpg': 0.0287,
      '.tga': 0.0191,
      '.psd': 0.0287,
      '.aep': 0.0191,
      '.mp4': 0.0287,
      '.mov': 0.0096,
      '.zip': 0.0191,
      '.igs': 0.003,
      '.iges': 0.003,
      '.step': 0.003,
      '.stp': 0.003,
      '.ifc': 0.003,
      '.ply': 0.003,
      '.3mf': 0.003,
      '.dxf': 0.003,
      '.dwg': 0.003,
      '.blend1': 0.003,
      '.ktx2': 0.003,
      '.dds': 0.003,
      '.lottie': 0.003,
      '.moc3': 0.003,
      '.atlas': 0.003
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.creative-assets-exclusive-1',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-2',
        type: 'extension',
        value: '.c4d',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-3',
        type: 'extension',
        value: '.max',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-4',
        type: 'extension',
        value: '.ma',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-5',
        type: 'extension',
        value: '.mb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-6',
        type: 'extension',
        value: '.zpr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-7',
        type: 'extension',
        value: '.ztl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-8',
        type: 'extension',
        value: '.hip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-9',
        type: 'extension',
        value: '.spp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-10',
        type: 'extension',
        value: '.sbsar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-1',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-11',
        type: 'extension',
        value: '.mtl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-2',
        type: 'extension',
        value: '.fbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-3',
        type: 'extension',
        value: '.gltf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-4',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-12',
        type: 'extension',
        value: '.usd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-13',
        type: 'extension',
        value: '.usdz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-14',
        type: 'extension',
        value: '.abc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-15',
        type: 'extension',
        value: '.dae',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-exclusive-16',
        type: 'extension',
        value: '.stl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-5',
        type: 'extension',
        value: '.exr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-6',
        type: 'extension',
        value: '.hdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-7',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-8',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-9',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-10',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-13-tga',
        type: 'extension',
        value: '.tga',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-14-psd',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-15-aep',
        type: 'extension',
        value: '.aep',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-11',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-12',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-common-13',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-igs',
        type: 'extension',
        value: '.igs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-iges',
        type: 'extension',
        value: '.iges',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-step',
        type: 'extension',
        value: '.step',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-stp',
        type: 'extension',
        value: '.stp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-ifc',
        type: 'extension',
        value: '.ifc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-ply',
        type: 'extension',
        value: '.ply',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-3mf',
        type: 'extension',
        value: '.3mf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-dxf',
        type: 'extension',
        value: '.dxf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-dwg',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-blend1',
        type: 'extension',
        value: '.blend1',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-ktx2',
        type: 'extension',
        value: '.ktx2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-dds',
        type: 'extension',
        value: '.dds',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-moc3',
        type: 'extension',
        value: '.moc3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ext-atlas',
        type: 'extension',
        value: '.atlas',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.creative-assets-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ignore-5',
        type: 'extension',
        value: '.blend2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.creative-assets-ignore-6',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: { videoQuotaMax: 40, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.freelance-business-delivery',
    templateId: 'tpl_freelance_business_delivery',
    targetIdentityIds: ['id.creator.freelance', 'id.edu.trainer'],
    name: t('自由职业接单与交付库'),
    summary: t(
      '适合独立创作者、自由职业者与独立顾问的商业管理架构：客户Brief与报价排期、签约合同、过程版交付、结算发票与作品集归档'
    ),
    version: '1.0.0',
    persona: 'freelancer',
    category: 'creative',
    naming_pattern: t('[客户名称]_[项目内容]_[文件用途]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-接单与报价'),
        children: [{ name: t('客户需求与沟通记录') }, { name: t('工时评估与报价单') }]
      },
      {
        name: t('02-合同与收款'),
        children: [{ name: t('合作协议与保密协议') }, { name: t('预付款与请款凭证') }]
      },
      {
        name: t('03-项目执行'),
        children: [{ name: t('初稿与过程版本') }, { name: t('客户反馈与修改记录') }]
      },
      {
        name: t('04-交付与结算'),
        children: [{ name: t('终稿交付包') }, { name: t('验收单与发票回单') }]
      },
      {
        name: t('05-作品集与个人品牌'),
        children: [{ name: t('案例展示与作品集') }, { name: t('服务介绍与报价手册') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.pdf': 0.2192,
      '.docx': 0.1238,
      '.doc': 0.019,
      '.xlsx': 0.0952,
      '.xls': 0.0095,
      '.pptx': 0.0286,
      '.md': 0.019,
      '.txt': 0.019,
      '.psd': 0.0476,
      '.ai': 0.0286,
      '.fig': 0.0095,
      '.indd': 0.0095,
      '.svg': 0.019,
      '.png': 0.0762,
      '.jpg': 0.0571,
      '.jpeg': 0.019,
      '.zip': 0.0666,
      '.rar': 0.019,
      '.7z': 0.0095,
      '.mp4': 0.0286,
      '.mov': 0.0095,
      '.ofd': 0.019,
      '.psb': 0.003,
      '.eps': 0.003,
      '.cdr': 0.003,
      '.idml': 0.003,
      '.af': 0.003,
      '.afdesign': 0.003,
      '.afphoto': 0.003,
      '.afpub': 0.003,
      '.sketch': 0.003,
      '.xd': 0.003,
      '.blend': 0.003,
      '.glb': 0.003,
      '.step': 0.003,
      '.dwg': 0.003,
      '.ttf': 0.003,
      '.otf': 0.003
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.freelance-business-delivery-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-5',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-6',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-7',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-8',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-9',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-10',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-21',
        type: 'extension',
        value: '.fig',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-22',
        type: 'extension',
        value: '.indd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-11',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-12',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-13',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-14',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-15',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-16',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-17',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-18',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-19',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-common-20',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-psb',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-eps',
        type: 'extension',
        value: '.eps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-cdr',
        type: 'extension',
        value: '.cdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-idml',
        type: 'extension',
        value: '.idml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-af',
        type: 'extension',
        value: '.af',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-afdesign',
        type: 'extension',
        value: '.afdesign',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-afpub',
        type: 'extension',
        value: '.afpub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-sketch',
        type: 'extension',
        value: '.sketch',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-xd',
        type: 'extension',
        value: '.xd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-blend',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-glb',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-step',
        type: 'extension',
        value: '.step',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-dwg',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.freelance-business-delivery-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ignore-7',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ignore-8',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.freelance-business-delivery-ignore-9',
        type: 'extension',
        value: '.dmg',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 24, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'password_vault_cracker']
  },
  {
    id: 'builtin.workflow.pkm-knowledge-vault',
    templateId: 'tpl_pkm_knowledge_vault',
    targetIdentityIds: [
      'id.life.novel_reader',
      'id.life.digital_hoarder',
      'id.student.self_learner',
      'id.student.exam'
    ],
    name: t('个人知识库与学习笔记'),
    summary: t(
      '适合自学者、终身学者与数字知识创作者的第二大脑架构：文献收集箱、卡片盒原子笔记、技能实战项目工程与长期思维复盘'
    ),
    version: '1.0.0',
    persona: 'general',
    category: 'entertainment',
    naming_pattern: t('[知识主题]_[核心观点]_[来源出处]'),
    naming_template: `[{TAG:${concept('学科领域')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-随手记收集箱'),
        children: [{ name: t('网页剪藏与摘录') }, { name: t('灵感便签与待整理') }]
      },
      {
        name: t('02-知识卡片'),
        children: [{ name: t('读书文章摘录卡') }, { name: t('自己总结的核心笔记') }]
      },
      {
        name: t('03-课程与技能学习'),
        children: [{ name: t('课程笔记与习题') }, { name: t('练习项目与实操记录') }]
      },
      {
        name: t('04-读书笔记'),
        children: [{ name: t('电子书与精读摘录') }, { name: t('书评与思维导图') }]
      },
      {
        name: t('05-复盘与输出'),
        children: [{ name: t('月度与年度复盘') }, { name: t('已发布的文章博客') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.md': 0.2953,
      '.markdown': 0.0197,
      '.txt': 0.1182,
      '.pdf': 0.1478,
      '.epub': 0.0591,
      '.html': 0.0591,
      '.mhtml': 0.0296,
      '.docx': 0.0591,
      '.xmind': 0.0394,
      '.canvas': 0.0296,
      '.png': 0.0788,
      '.jpg': 0.0493,
      '.excalidraw': 0.005,
      '.drawio': 0.005,
      '.svg': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-1',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-exclusive-1',
        type: 'extension',
        value: '.markdown',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-2',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-3',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-4',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-5',
        type: 'extension',
        value: '.html',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-exclusive-2',
        type: 'extension',
        value: '.mhtml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-6',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-exclusive-3',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-exclusive-4',
        type: 'extension',
        value: '.canvas',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-7',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-common-8',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-ext-excalidraw',
        type: 'extension',
        value: '.excalidraw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-ext-drawio',
        type: 'extension',
        value: '.drawio',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.pkm-knowledge-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pkm-knowledge-vault-ignore-7',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { enableOfficeCover: false, extractPages: 10, videoQuotaMax: 8 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.gaming',
    templateId: 'tpl_gamer_library',
    targetIdentityIds: ['id.hobby.gamer', 'id.life.acg_fan'],
    name: t('游戏玩家资料库'),
    summary: t(
      '专为单机/主机玩家设计，涵盖游戏安装本体、本地通关存档备份、MOD补丁与汉化、精彩录屏及攻略Wiki'
    ),
    version: '1.0.0',
    persona: 'gamer',
    category: 'entertainment',
    naming_pattern: t('[游戏名称]_[内容主题]_[场景或战绩]'),
    naming_template: `[{TAG:${concept('游戏类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-游戏安装文件'),
        children: [{ name: t('电脑游戏安装包') }, { name: t('模拟器与怀旧游戏') }]
      },
      {
        name: t('02-存档与设置'),
        children: [{ name: t('本地存档备份') }, { name: t('画质与按键设置') }]
      },
      {
        name: t('03-模组与补丁'),
        children: [{ name: t('模组与材质包') }, { name: t('汉化与联机补丁') }]
      },
      {
        name: t('04-截图与录像'),
        children: [{ name: t('游戏截图与壁纸') }, { name: t('精彩时刻录像') }]
      },
      {
        name: t('05-攻略与设定集'),
        children: [{ name: t('通关攻略与收集地图') }, { name: t('电子设定集与原画') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.sav': 0.06,
      '.srm': 0.02,
      '.dem': 0.02,
      '.replay': 0.02,
      '.nes': 0.02,
      '.sfc': 0.02,
      '.gb': 0.01,
      '.gba': 0.02,
      '.nds': 0.02,
      '.n64': 0.01,
      '.z64': 0.01,
      '.iso': 0.04,
      '.chd': 0.02,
      '.wbfs': 0.01,
      '.cia': 0.01,
      '.xci': 0.01,
      '.nsp': 0.01,
      '.pkg': 0.01,
      '.zip': 0.06,
      '.rar': 0.03,
      '.7z': 0.02,
      '.pak': 0.02,
      '.cfg': 0.02,
      '.ini': 0.02,
      '.png': 0.12,
      '.jpg': 0.08,
      '.jpeg': 0.02,
      '.mp4': 0.1,
      '.mkv': 0.04,
      '.webm': 0.02,
      '.pdf': 0.07,
      '.txt': 0.04
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.gaming-exclusive-1',
        type: 'extension',
        value: '.sav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-2',
        type: 'extension',
        value: '.srm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-3',
        type: 'extension',
        value: '.dem',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-4',
        type: 'extension',
        value: '.replay',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-5',
        type: 'extension',
        value: '.nes',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-6',
        type: 'extension',
        value: '.sfc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-7',
        type: 'extension',
        value: '.gb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-8',
        type: 'extension',
        value: '.gba',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-9',
        type: 'extension',
        value: '.nds',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-10',
        type: 'extension',
        value: '.n64',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-11',
        type: 'extension',
        value: '.z64',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-1',
        type: 'extension',
        value: '.iso',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-12',
        type: 'extension',
        value: '.chd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-13',
        type: 'extension',
        value: '.wbfs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-14',
        type: 'extension',
        value: '.cia',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-15',
        type: 'extension',
        value: '.xci',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-16',
        type: 'extension',
        value: '.nsp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-17',
        type: 'extension',
        value: '.pkg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-2',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-3',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-4',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-exclusive-18',
        type: 'extension',
        value: '.pak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-5',
        type: 'extension',
        value: '.cfg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-6',
        type: 'extension',
        value: '.ini',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-7',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-8',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-9',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-10',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-11',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-12',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-13',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-common-14',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.gaming-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.gaming-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: { videoQuotaMax: 32, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.novel',
    templateId: 'tpl_novel_reading_library',
    targetIdentityIds: ['id.life.novel_reader'],
    name: t('小说与电子书书库'),
    summary: t(
      '专为小说读者与书友打造，分类收录网络小说连载、精排EPUB/TXT、出版物经典、轻小说与个人推书书单'
    ),
    version: '1.0.0',
    persona: 'reader',
    category: 'entertainment',
    naming_pattern: t('[书名]_[题材流派]_[卷册信息]'),
    naming_template: `《{SMART_NAME}》_[{TAG:${concept('作者')}}]_[{TAG:${concept('出版状态')}}]`,
    preset_directory_tree: [
      { name: t('01-最近在读与追更'), children: [{ name: t('连载网文最新更新') }] },
      {
        name: t('02-网络小说'),
        children: [
          { name: t('玄幻仙侠与修真') },
          { name: t('科幻无限与系统流') },
          { name: t('都市职场与历史军事') }
        ]
      },
      {
        name: t('03-经典名著与出版书'),
        children: [{ name: t('世界文学名著') }, { name: t('社科人文与哲学历史') }]
      },
      {
        name: t('04-轻小说与同人'),
        children: [{ name: t('日系轻小说') }, { name: t('同人小说') }]
      },
      { name: t('05-精校收藏版'), children: [{ name: t('已校对精排电子书') }] },
      { name: t('06-书单与书评'), children: [{ name: t('私人书单与五星书评') }] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.epub': 0.29,
      '.mobi': 0.1,
      '.azw': 0.02,
      '.azw3': 0.08,
      '.kfx': 0.02,
      '.fb2': 0.01,
      '.umd': 0.01,
      '.djvu': 0.02,
      '.pdf': 0.12,
      '.txt': 0.2,
      '.doc': 0.01,
      '.docx': 0.02,
      '.zip': 0.05,
      '.rar': 0.03,
      '.7z': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.novel-exclusive-1',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-exclusive-2',
        type: 'extension',
        value: '.mobi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-exclusive-3',
        type: 'extension',
        value: '.azw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-exclusive-4',
        type: 'extension',
        value: '.azw3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-exclusive-5',
        type: 'extension',
        value: '.kfx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-exclusive-6',
        type: 'extension',
        value: '.fb2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-exclusive-7',
        type: 'extension',
        value: '.umd',
        isActive: true,
        isSystem: true
      },

      {
        id: 'builtin.workflow.novel-exclusive-9',
        type: 'extension',
        value: '.djvu',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-common-2',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-common-5',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-common-6',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-common-7',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.novel-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-ignore-6',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.novel-ignore-7',
        type: 'extension',
        value: '.apk',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: {
      enableImageOcr: false,
      maxDocumentOcrItems: 0,
      extractPages: 15,
      enableOfficeCover: false,
      videoQuotaMax: 8
    },
    enabledWorkspacePlugins: ['perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.movie-cinema',
    templateId: 'tpl_home_theater_audiophile',
    targetIdentityIds: [
      'id.life.audiophile_cinephile',
      'id.scene.movies_tv_collection',
      'id.scene.music_collection_vault'
    ],
    name: t('家庭影院影音收藏库'),
    summary: t('汇集4K UHD HDR原盘蓝光电影、无损音乐FLAC/DSD、追剧剧集季集归档与双语外挂字幕'),
    version: '1.0.0',
    persona: 'cinephile',
    category: 'entertainment',
    naming_pattern: t('[影视作品名]_[年份]_[季集或版本]'),
    naming_template: `{SMART_NAME}_[{TAG:${concept('画质等级')}}]`,
    preset_directory_tree: [
      {
        name: t('01-电影收藏'),
        children: [{ name: t('4K蓝光原盘') }, { name: t('高清压制电影') }]
      },
      {
        name: t('02-电视剧集'),
        children: [{ name: t('欧美剧集') }, { name: t('日韩与华语剧集') }]
      },
      {
        name: t('03-动漫番剧'),
        children: [{ name: t('连载与完结番剧') }, { name: t('剧场版与特别篇') }]
      },
      { name: t('04-无损音乐'), children: [{ name: t('无损专辑') }, { name: t('影视游戏原声') }] },
      {
        name: t('05-字幕与海报信息'),
        children: [{ name: t('外挂字幕') }, { name: t('海报与影片简介') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.mkv': 0.25,
      '.mp4': 0.15,
      '.m2ts': 0.05,
      '.ts': 0.02,
      '.avi': 0.02,
      '.wmv': 0.01,
      '.mov': 0.02,
      '.flv': 0.01,
      '.webm': 0.01,
      '.rmvb': 0.02,
      '.iso': 0.06,
      '.bdmv': 0.01,
      '.flac': 0.06,
      '.ape': 0.02,
      '.wav': 0.01,
      '.dsf': 0.01,
      '.dff': 0.01,
      '.mp3': 0.02,
      '.m4a': 0.01,
      '.cue': 0.01,
      '.srt': 0.06,
      '.ass': 0.04,
      '.ssa': 0.01,
      '.sub': 0.01,
      '.idx': 0.01,
      '.vtt': 0.01,
      '.sup': 0.01,
      '.nfo': 0.02,
      '.jpg': 0.03,
      '.png': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.movie-cinema-common-1',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-2',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-1',
        type: 'extension',
        value: '.m2ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-3',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-4',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-5',
        type: 'extension',
        value: '.wmv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-6',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-7',
        type: 'extension',
        value: '.flv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-8',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-2',
        type: 'extension',
        value: '.rmvb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-3',
        type: 'extension',
        value: '.iso',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-4',
        type: 'extension',
        value: '.bdmv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-9',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-5',
        type: 'extension',
        value: '.ape',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-10',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-6',
        type: 'extension',
        value: '.dsf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-7',
        type: 'extension',
        value: '.dff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-11',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-12',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-8',
        type: 'extension',
        value: '.cue',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-13',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-14',
        type: 'extension',
        value: '.ass',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-9',
        type: 'extension',
        value: '.ssa',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-15',
        type: 'extension',
        value: '.sub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-10',
        type: 'extension',
        value: '.idx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-11',
        type: 'extension',
        value: '.vtt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-exclusive-12',
        type: 'extension',
        value: '.sup',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-16',
        type: 'extension',
        value: '.nfo',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-17',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-common-18',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.movie-cinema-ignore-3',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-ignore-5',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.movie-cinema-ignore-7',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'VIDEO_CREATOR',
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'archive_vfs_parser',
      'face_recognition_tool',
      'object_detection_pro'
    ],
    mediaFlags: { tsAsVideo: true }
  },
  {
    id: 'builtin.workflow.anime-comic',
    templateId: 'tpl_acg_anime_manga',
    targetIdentityIds: ['id.life.acg_fan'],
    name: t('动漫与同人收藏库'),
    summary: t(
      '专为动漫爱好者与ACG同好打造，涵盖季度新番追番、高清漫画分卷、Pixiv插画壁纸、广播剧Drama与展会周边'
    ),
    version: '1.0.0',
    persona: 'otaku',
    category: 'entertainment',
    naming_pattern: t('[作品名称]_[卷册或话数]_[内容主题]'),
    naming_template: `[{TAG:${concept('作者')}}]{SMART_NAME}_[{TAG:${concept('作品来源')}}]`,
    preset_directory_tree: [
      { name: t('01-追番清单'), children: [{ name: t('本季新番与待看') }] },
      {
        name: t('02-漫画收藏'),
        children: [{ name: t('单行本与全卷漫画') }, { name: t('全彩条漫') }]
      },
      {
        name: t('03-插画与壁纸'),
        children: [{ name: t('画师画集') }, { name: t('电脑与手机壁纸') }]
      },
      {
        name: t('04-广播剧与歌曲'),
        children: [{ name: t('广播剧与角色歌') }, { name: t('动画片头片尾曲') }]
      },
      {
        name: t('05-同人志与展会'),
        children: [{ name: t('同人志收藏') }, { name: t('展会购物清单') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.cbz': 0.1715,
      '.cbr': 0.0955,
      '.cb7': 0.0191,
      '.cbt': 0.0096,
      '.pdf': 0.0573,
      '.epub': 0.0287,
      '.zip': 0.0955,
      '.rar': 0.0573,
      '.7z': 0.0287,
      '.jpg': 0.1146,
      '.jpeg': 0.0287,
      '.png': 0.0764,
      '.webp': 0.0191,
      '.gif': 0.0096,
      '.psd': 0.0191,
      '.clip': 0.0191,
      '.mp3': 0.0382,
      '.flac': 0.0287,
      '.wav': 0.0096,
      '.m4a': 0.0096,
      '.txt': 0.0191,
      '.moc3': 0.005,
      '.atlas': 0.005,
      '.lottie': 0.005,
      '.ase': 0.005,
      '.aseprite': 0.005,
      '.psb': 0.005,
      '.afphoto': 0.005,
      '.ai': 0.005,
      '.svg': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.anime-comic-exclusive-1',
        type: 'extension',
        value: '.cbz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-exclusive-2',
        type: 'extension',
        value: '.cbr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-exclusive-3',
        type: 'extension',
        value: '.cb7',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-exclusive-4',
        type: 'extension',
        value: '.cbt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-exclusive-5',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-2',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-3',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-4',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-5',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-6',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-7',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-8',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-9',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-9-psd',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-exclusive-7',
        type: 'extension',
        value: '.clip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-10',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-11',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-12',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-13',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-common-14',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-moc3',
        type: 'extension',
        value: '.moc3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-atlas',
        type: 'extension',
        value: '.atlas',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-ase',
        type: 'extension',
        value: '.ase',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-aseprite',
        type: 'extension',
        value: '.aseprite',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-psb',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-ai',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.anime-comic-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.anime-comic-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: { videoQuotaMax: 8, audioAnalysisDurationSec: 60 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.pc-hardware-gear',
    templateId: 'tpl_pc_hardware_gear',
    targetIdentityIds: ['id.life.tech_geek'],
    name: t('电脑装机与硬件资料库'),
    summary: t(
      '收录装机方案配置单、主板显卡BIOS固件、外设按键宏、基准跑分截图与数码发票电子保修卡'
    ),
    version: '1.0.0',
    persona: 'tech_geek',
    category: 'entertainment',
    naming_pattern: t('[硬件品牌型号]_[资料类型]_[要点]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-装机配置单'),
        children: [{ name: t('配置清单与预算') }, { name: t('比价与选购记录') }]
      },
      {
        name: t('02-驱动与固件'),
        children: [{ name: t('主板BIOS与固件') }, { name: t('网卡声卡蓝牙驱动') }]
      },
      { name: t('03-外设设置'), children: [{ name: t('键鼠灯效与宏设置') }] },
      {
        name: t('04-测试与跑分'),
        children: [{ name: t('跑分截图') }, { name: t('烤机温度记录') }]
      },
      {
        name: t('05-说明书与保修'),
        children: [{ name: t('产品说明书') }, { name: t('发票与保修凭证') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.rom': 0.06,
      '.cap': 0.05,
      '.bin': 0.05,
      '.bio': 0.02,
      '.fd': 0.02,
      '.exe': 0.12,
      '.msi': 0.05,
      '.zip': 0.1,
      '.rar': 0.03,
      '.7z': 0.02,
      '.inf': 0.02,
      '.pdf': 0.12,
      '.jpg': 0.08,
      '.jpeg': 0.02,
      '.png': 0.1,
      '.txt': 0.04,
      '.xlsx': 0.05,
      '.csv': 0.02,
      '.html': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.pc-hardware-gear-exclusive-1',
        type: 'extension',
        value: '.rom',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-exclusive-2',
        type: 'extension',
        value: '.cap',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-exclusive-3',
        type: 'extension',
        value: '.bin',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-exclusive-4',
        type: 'extension',
        value: '.bio',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-exclusive-5',
        type: 'extension',
        value: '.fd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-2',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-3',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-4',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-5',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-exclusive-6',
        type: 'extension',
        value: '.inf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-7',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-8',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-9',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-10',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-11',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-12',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-common-13',
        type: 'extension',
        value: '.html',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.pc-hardware-gear-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pc-hardware-gear-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.cooking-recipes-vault',
    templateId: 'tpl_cooking_recipes_vault',
    targetIdentityIds: ['id.life.cooking_foodie', 'id.health.nutritionist'],
    name: t('家常菜谱与烘焙食谱库'),
    summary: t(
      '管理私房家常快手菜、西式烘焙配方表、养生靓汤清单、精选调饮鸡尾酒与美食探店打卡记录'
    ),
    version: '1.0.0',
    persona: 'foodie',
    category: 'entertainment',
    naming_pattern: t('[菜名]_[菜系或场景]_[关键食材]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-家常菜与主食'),
        children: [{ name: t('快手小炒步骤图解') }, { name: t('面点与主食配方') }]
      },
      {
        name: t('02-烘焙与甜品'),
        children: [{ name: t('蛋糕面包配方') }, { name: t('饼干与甜品') }]
      },
      {
        name: t('03-汤羹与饮品'),
        children: [{ name: t('煲汤炖品配方') }, { name: t('咖啡调酒与饮品') }]
      },
      { name: t('04-采购与食材清单'), children: [{ name: t('采购清单与调料推荐') }] },
      {
        name: t('05-探店与宴客菜单'),
        children: [{ name: t('探店打卡记录') }, { name: t('宴客菜单规划') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.241,
      '.docx': 0.1095,
      '.doc': 0.0328,
      '.txt': 0.0656,
      '.md': 0.0328,
      '.epub': 0.0328,
      '.xlsx': 0.0328,
      '.jpg': 0.1498,
      '.jpeg': 0.0332,
      '.png': 0.0666,
      '.heic': 0.0332,
      '.webp': 0.0167,
      '.mp4': 0.1095,
      '.mov': 0.0437
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-4',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-5',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-epub',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-6',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-7',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-8',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-9',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-10',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-11',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-12',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-common-13',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.cooking-recipes-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cooking-recipes-vault-ignore-6',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { enableOfficeCover: false, videoQuotaMax: 24, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.pet-care-diary',
    templateId: 'tpl_pet_care_diary',
    targetIdentityIds: ['id.life.pet_owner'],
    name: t('宠物健康档案与成长相册'),
    summary: t('全面记录宠物疫苗免疫簿、驱虫化验单、日常高清萌照、主粮成分评测与每月养宠开销记账'),
    version: '1.0.0',
    persona: 'pet_owner',
    category: 'entertainment',
    naming_pattern: t('[宠物名字]_[事件主题]_[场景]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-健康与疫苗档案'),
        children: [{ name: t('疫苗本与驱虫记录') }, { name: t('病历与化验报告') }]
      },
      {
        name: t('02-成长相册'),
        children: [{ name: t('成长照片与萌照') }, { name: t('搞笑视频与表情包') }]
      },
      { name: t('03-喂养与口粮'), children: [{ name: t('主粮成分与零食测评') }] },
      { name: t('04-开销记账'), children: [{ name: t('每月花销明细') }] },
      {
        name: t('05-用品与出行'),
        children: [{ name: t('用品说明书') }, { name: t('寄养协议与出行证明') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.jpg': 0.1448,
      '.jpeg': 0.031,
      '.png': 0.0517,
      '.heic': 0.0414,
      '.webp': 0.0103,
      '.gif': 0.0207,
      '.mp4': 0.2668,
      '.mov': 0.1333,
      '.pdf': 0.1333,
      '.docx': 0.05,
      '.xlsx': 0.0667,
      '.txt': 0.05
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.pet-care-diary-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-5',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-6',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-7',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-8',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-9',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-10',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-11',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-common-12',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.pet-care-diary-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.pet-care-diary-ignore-6',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: { videoQuotaMax: 24, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'object_detection_pro'],
    defaultLayout: 'all-row'
  },
  {
    id: 'builtin.workflow.travel-outdoor-journey',
    templateId: 'tpl_travel_outdoor_journey',
    targetIdentityIds: ['id.life.traveler'],
    name: t('旅行规划与户外记录库'),
    summary: t(
      '涵盖自驾游路书、机票酒店订单凭单、相机RAW原始底片、精修风景照、GPX徒步轨迹与纪念票根'
    ),
    version: '1.0.0',
    persona: 'traveler',
    category: 'entertainment',
    naming_pattern: t('[目的地或活动]_[内容主题]_[细节或时间]'),
    naming_template: `[{TAG:${concept('地理位置')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-行程与订单'),
        children: [{ name: t('行程路书与打卡计划') }, { name: t('机票车票与酒店凭证') }]
      },
      { name: t('02-旅途照片'), children: [{ name: t('相机原片') }, { name: t('手机随手拍') }] },
      {
        name: t('03-精修与视频'),
        children: [{ name: t('精修照片与九宫格') }, { name: t('旅行视频与剪辑工程') }]
      },
      {
        name: t('04-户外轨迹与装备'),
        children: [{ name: t('徒步骑行轨迹') }, { name: t('装备清单') }]
      },
      {
        name: t('05-票根与游记'),
        children: [{ name: t('门票票根') }, { name: t('旅行手账与游记') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.jpg': 0.22,
      '.jpeg': 0.05,
      '.png': 0.04,
      '.heic': 0.08,
      '.dng': 0.03,
      '.cr2': 0.02,
      '.cr3': 0.02,
      '.nef': 0.02,
      '.arw': 0.02,
      '.raf': 0.01,
      '.orf': 0.01,
      '.rw2': 0.01,
      '.mp4': 0.12,
      '.mov': 0.06,
      '.insv': 0.01,
      '.gpx': 0.05,
      '.kml': 0.02,
      '.kmz': 0.01,
      '.fit': 0.03,
      '.tcx': 0.01,
      '.pdf': 0.07,
      '.docx': 0.02,
      '.xlsx': 0.03,
      '.txt': 0.02,
      '.prproj': 0.01,
      '.drp': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-1',
        type: 'extension',
        value: '.dng',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-2',
        type: 'extension',
        value: '.cr2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-3',
        type: 'extension',
        value: '.cr3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-4',
        type: 'extension',
        value: '.nef',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-5',
        type: 'extension',
        value: '.arw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-6',
        type: 'extension',
        value: '.raf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-7',
        type: 'extension',
        value: '.orf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-8',
        type: 'extension',
        value: '.rw2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-5',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-6',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-9',
        type: 'extension',
        value: '.insv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-10',
        type: 'extension',
        value: '.gpx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-11',
        type: 'extension',
        value: '.kml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-12',
        type: 'extension',
        value: '.kmz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-13',
        type: 'extension',
        value: '.fit',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-14',
        type: 'extension',
        value: '.tcx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-8',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-9',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-common-10',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-15',
        type: 'extension',
        value: '.prproj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-exclusive-16',
        type: 'extension',
        value: '.drp',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.travel-outdoor-journey-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-ignore-6',
        type: 'extension',
        value: '.lrv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travel-outdoor-journey-ignore-7',
        type: 'extension',
        value: '.thm',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: { videoQuotaMax: 32, videoAsrDurationSec: 30 },
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'face_recognition_tool',
      'object_detection_pro'
    ],
    defaultLayout: 'all-row'
  },
  {
    id: 'builtin.workflow.music-audio',
    templateId: 'tpl_audio_sound_engineering',
    targetIdentityIds: ['id.creator.sound_designer', 'id.scene.voice_recordings_audio'],
    name: t('音乐制作与录音工程库'),
    summary: t(
      '支持DAW编曲宿主工程、采样音效库Loops、人声分轨干声、合成器音色预设、混音母带与商用版权'
    ),
    version: '1.0.0',
    persona: 'audiophile',
    category: 'creative',
    naming_pattern: t('[项目名称]_[曲目或音轨]_[制作阶段]'),
    naming_template: `[{TAG:${concept('音乐类型')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('01-编曲工程'),
        children: [{ name: t('宿主软件工程文件') }, { name: t('工程备份与版本') }]
      },
      {
        name: t('02-采样与音色'),
        children: [{ name: t('单音采样与循环乐句') }, { name: t('合成器预设') }]
      },
      {
        name: t('03-录音与分轨'),
        children: [{ name: t('人声干声') }, { name: t('乐器分轨与MIDI') }]
      },
      {
        name: t('04-混音与母带'),
        children: [{ name: t('小样试听版') }, { name: t('最终母带成品') }]
      },
      {
        name: t('05-版权与授权'),
        children: [{ name: t('音效授权证书') }, { name: t('分账与合作合同') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.als': 0.05,
      '.cpr': 0.04,
      '.npr': 0.01,
      '.logicx': 0.04,
      '.flp': 0.04,
      '.ptx': 0.03,
      '.rpp': 0.02,
      '.song': 0.01,
      '.wav': 0.28,
      '.aif': 0.04,
      '.aiff': 0.02,
      '.flac': 0.05,
      '.mp3': 0.06,
      '.m4a': 0.02,
      '.ogg': 0.01,
      '.dsf': 0.01,
      '.dff': 0.01,
      '.mid': 0.04,
      '.midi': 0.01,
      '.fxp': 0.03,
      '.fxb': 0.01,
      '.vstpreset': 0.02,
      '.nki': 0.02,
      '.sfz': 0.01,
      '.sf2': 0.01,
      '.rx2': 0.01,
      '.cue': 0.01,
      '.pdf': 0.04,
      '.docx': 0.02,
      '.zip': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.music-audio-exclusive-1',
        type: 'extension',
        value: '.als',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-2',
        type: 'extension',
        value: '.cpr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-3',
        type: 'extension',
        value: '.npr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-4',
        type: 'extension',
        value: '.logicx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-5',
        type: 'extension',
        value: '.flp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-6',
        type: 'extension',
        value: '.ptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-7',
        type: 'extension',
        value: '.rpp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-8',
        type: 'extension',
        value: '.song',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-1',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-9',
        type: 'extension',
        value: '.aif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-10',
        type: 'extension',
        value: '.aiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-11',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-2',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-3',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-4',
        type: 'extension',
        value: '.ogg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-12',
        type: 'extension',
        value: '.dsf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-13',
        type: 'extension',
        value: '.dff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-14',
        type: 'extension',
        value: '.mid',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-15',
        type: 'extension',
        value: '.midi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-16',
        type: 'extension',
        value: '.fxp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-17',
        type: 'extension',
        value: '.fxb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-18',
        type: 'extension',
        value: '.vstpreset',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-19',
        type: 'extension',
        value: '.nki',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-20',
        type: 'extension',
        value: '.sfz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-21',
        type: 'extension',
        value: '.sf2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-exclusive-22',
        type: 'extension',
        value: '.rx2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-5',
        type: 'extension',
        value: '.cue',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-7',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-common-8',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.music-audio-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-ignore-6',
        type: 'extension',
        value: '.asd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.music-audio-ignore-7',
        type: 'extension',
        value: '.reapeaks',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'AUDIO_VOICE_RECORD',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.graphic-brand-design',
    templateId: 'tpl_graphic_brand_design',
    targetIdentityIds: [
      'id.designer.graphic',
      'id.designer.illustrator',
      'id.scene.design_graphics_assets'
    ],
    name: t('品牌设计与印刷物料库'),
    summary: t('规范管理企业VI视觉手册、印刷画册排版、CMYK印刷校色打样、商用矢量字体与品牌KV海报'),
    version: '1.0.0',
    persona: 'designer',
    category: 'creative',
    naming_pattern: t('[客户品牌]_[物料名称]_[使用场景]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('01-品牌规范'),
        children: [{ name: t('品牌视觉手册') }, { name: t('标志源文件与标准色') }]
      },
      {
        name: t('02-印刷物料'),
        children: [{ name: t('画册折页与易拉宝') }, { name: t('打样与印刷校色文件') }]
      },
      {
        name: t('03-海报与主视觉'),
        children: [{ name: t('活动海报与主视觉') }, { name: t('电商主图与宣传图') }]
      },
      {
        name: t('04-字体与素材'),
        children: [{ name: t('商用授权字体') }, { name: t('矢量素材与图标') }]
      },
      {
        name: t('05-交付与版权'),
        children: [{ name: t('客户确认单') }, { name: t('版权协议与授权书') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.ai': 0.1541,
      '.cdr': 0.0772,
      '.indd': 0.0772,
      '.idml': 0.0193,
      '.psd': 0.0965,
      '.psb': 0.0097,
      '.afdesign': 0.0097,
      '.afpub': 0.0097,
      '.fig': 0.0193,
      '.eps': 0.0483,
      '.svg': 0.0483,
      '.pdf': 0.1351,
      '.png': 0.0772,
      '.jpg': 0.0386,
      '.jpeg': 0.0097,
      '.tif': 0.0289,
      '.tiff': 0.0097,
      '.ttf': 0.0289,
      '.otf': 0.0289,
      '.woff': 0.0097,
      '.woff2': 0.0097,
      '.zip': 0.0193,
      '.af': 0.005,
      '.afphoto': 0.005,
      '.ttc': 0.005,
      '.eot': 0.005,
      '.xd': 0.005,
      '.sketch': 0.005,
      '.exr': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-1',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-2',
        type: 'extension',
        value: '.cdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-3',
        type: 'extension',
        value: '.indd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-4',
        type: 'extension',
        value: '.idml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-1',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-5',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-6',
        type: 'extension',
        value: '.afdesign',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-7',
        type: 'extension',
        value: '.afpub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-8',
        type: 'extension',
        value: '.fig',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-2',
        type: 'extension',
        value: '.eps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-3',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-4',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-5',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-6',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-7',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-8',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-9',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-9',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-10',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-11',
        type: 'extension',
        value: '.woff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-exclusive-12',
        type: 'extension',
        value: '.woff2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-common-10',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ext-af',
        type: 'extension',
        value: '.af',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ext-ttc',
        type: 'extension',
        value: '.ttc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ext-eot',
        type: 'extension',
        value: '.eot',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ext-xd',
        type: 'extension',
        value: '.xd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ext-sketch',
        type: 'extension',
        value: '.sketch',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ext-exr',
        type: 'extension',
        value: '.exr',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.graphic-brand-design-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.graphic-brand-design-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['archive_vfs_parser', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.illustration-cg-art',
    templateId: 'tpl_illustration_cg_art',
    targetIdentityIds: ['id.designer.illustrator', 'id.scene.design_graphics_assets'],
    name: t('插画与原画作品库'),
    summary: t(
      '针对商业插画师与原画设计师，涵盖构图线稿草图、分层工程PSD/Procreate、专属笔刷与商用授权书'
    ),
    version: '1.0.0',
    persona: 'illustrator',
    category: 'creative',
    naming_pattern: t('[约稿项目]_[角色或主题]_[绘制阶段]'),
    naming_template: `[{TAG:${concept('作品来源')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-约稿与授权'),
        children: [{ name: t('需求说明与参考图') }, { name: t('报价与授权合同') }]
      },
      { name: t('02-草图与线稿'), children: [{ name: t('构图草稿') }, { name: t('精修线稿') }] },
      {
        name: t('03-分层工程文件'),
        children: [{ name: t('分层上色源文件') }, { name: t('角色立绘与三视图') }]
      },
      {
        name: t('04-笔刷与纹理素材'),
        children: [{ name: t('笔刷预设') }, { name: t('纹理与贴图') }]
      },
      {
        name: t('05-成稿与交付'),
        children: [{ name: t('高清成图') }, { name: t('小样与水印预览') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
    extensionWeights: {
      '.psd': 0.1442,
      '.clip': 0.1249,
      '.procreate': 0.0865,
      '.sai': 0.0481,
      '.sai2': 0.0288,
      '.psb': 0.0192,
      '.kra': 0.024,
      '.mdp': 0.0096,
      '.csp': 0.0192,
      '.ai': 0.0288,
      '.eps': 0.0096,
      '.svg': 0.0192,
      '.png': 0.1492,
      '.jpg': 0.0673,
      '.jpeg': 0.0192,
      '.tif': 0.0288,
      '.tiff': 0.0096,
      '.webp': 0.0192,
      '.tga': 0.0096,
      '.abr': 0.0192,
      '.sut': 0.0096,
      '.brushset': 0.0144,
      '.pdf': 0.0288,
      '.docx': 0.0096,
      '.zip': 0.0144,
      '.ase': 0.003,
      '.aseprite': 0.003,
      '.moc3': 0.003,
      '.atlas': 0.003,
      '.lottie': 0.003,
      '.af': 0.003,
      '.afphoto': 0.003,
      '.afdesign': 0.003,
      '.cdr': 0.003,
      '.exr': 0.003,
      '.hdr': 0.003,
      '.ttf': 0.003,
      '.otf': 0.003
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-1',
        type: 'extension',
        value: '.clip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-2',
        type: 'extension',
        value: '.sai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-3',
        type: 'extension',
        value: '.sai2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-4',
        type: 'extension',
        value: '.procreate',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-1',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-5',
        type: 'extension',
        value: '.psb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-6',
        type: 'extension',
        value: '.kra',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-7',
        type: 'extension',
        value: '.mdp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-8',
        type: 'extension',
        value: '.csp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-9',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-10',
        type: 'extension',
        value: '.eps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-2',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-5',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-6',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-7',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-8',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-9',
        type: 'extension',
        value: '.tga',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-11',
        type: 'extension',
        value: '.abr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-12',
        type: 'extension',
        value: '.sut',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-exclusive-13',
        type: 'extension',
        value: '.brushset',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-10',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-11',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-common-12',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-ase',
        type: 'extension',
        value: '.ase',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-aseprite',
        type: 'extension',
        value: '.aseprite',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-moc3',
        type: 'extension',
        value: '.moc3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-atlas',
        type: 'extension',
        value: '.atlas',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-af',
        type: 'extension',
        value: '.af',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-afphoto',
        type: 'extension',
        value: '.afphoto',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-afdesign',
        type: 'extension',
        value: '.afdesign',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-cdr',
        type: 'extension',
        value: '.cdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-exr',
        type: 'extension',
        value: '.exr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-hdr',
        type: 'extension',
        value: '.hdr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.illustration-cg-art-ignore-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.illustration-cg-art-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.mobile-app-dev',
    templateId: 'tpl_mobile_app_dev',
    targetIdentityIds: ['id.dev.mobile'],
    name: t('手机 App 开发与上架工程库'),
    summary: t(
      '支持iOS/Android原生与Flutter/RN跨平台，包含双端工程、开发者打包证书、商店提审截图与发布包'
    ),
    version: '1.0.0',
    persona: 'engineer',
    category: 'office',
    naming_pattern: t('[项目名称]_[功能模块]_[内容要点]'),
    naming_template: `[{TAG:${concept('运行平台')}}]{SMART_NAME}_v{META:${t('版本')}}`,
    preset_directory_tree: [
      {
        name: t('01-iOS 工程源码'),
        children: [{ name: t('项目代码与界面文件') }, { name: t('依赖库与工程配置') }]
      },
      {
        name: t('02-Android 工程源码'),
        children: [{ name: t('项目代码与界面文件') }, { name: t('构建脚本与工程配置') }]
      },
      {
        name: t('03-跨平台工程源码'),
        children: [{ name: t('共用代码与组件') }, { name: t('图片资源与配置') }]
      },
      {
        name: t('04-签名证书与密钥'),
        children: [{ name: t('苹果证书与描述文件') }, { name: t('安卓签名密钥') }]
      },
      {
        name: t('05-打包与上架材料'),
        children: [{ name: t('安装包归档') }, { name: t('商店截图与文案') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.swift': 0.1058,
      '.m': 0.0194,
      '.h': 0.0291,
      '.mm': 0.0049,
      '.kt': 0.1019,
      '.kts': 0.0097,
      '.java': 0.0534,
      '.dart': 0.0728,
      '.js': 0.0243,
      '.jsx': 0.0097,
      '.ts': 0.0388,
      '.tsx': 0.0194,
      '.xml': 0.0728,
      '.json': 0.0534,
      '.yaml': 0.0194,
      '.yml': 0.0146,
      '.gradle': 0.0291,
      '.properties': 0.0097,
      '.plist': 0.0146,
      '.storyboard': 0.0097,
      '.xib': 0.0078,
      '.pbxproj': 0.0078,
      '.xcconfig': 0.0049,
      '.entitlements': 0.0039,
      '.mobileprovision': 0.0049,
      '.p12': 0.0029,
      '.cer': 0.0029,
      '.keystore': 0.0029,
      '.jks': 0.0029,
      '.ipa': 0.0243,
      '.apk': 0.0291,
      '.aab': 0.0146,
      '.aar': 0.0078,
      '.png': 0.0679,
      '.jpg': 0.0146,
      '.svg': 0.0243,
      '.md': 0.0194,
      '.zip': 0.0146,
      '.lottie': 0.005,
      '.ttf': 0.005,
      '.otf': 0.005,
      '.woff2': 0.005,
      '.ktx2': 0.005,
      '.excalidraw': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.mobile-app-dev-common-1',
        type: 'extension',
        value: '.swift',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-1',
        type: 'extension',
        value: '.m',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-2',
        type: 'extension',
        value: '.h',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-3',
        type: 'extension',
        value: '.mm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-2',
        type: 'extension',
        value: '.kt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-4',
        type: 'extension',
        value: '.kts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-3',
        type: 'extension',
        value: '.java',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-4',
        type: 'extension',
        value: '.dart',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-5',
        type: 'extension',
        value: '.js',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-6',
        type: 'extension',
        value: '.jsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-7',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-8',
        type: 'extension',
        value: '.tsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-9',
        type: 'extension',
        value: '.xml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-10',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-11',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-12',
        type: 'extension',
        value: '.yml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-13',
        type: 'extension',
        value: '.gradle',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-14',
        type: 'extension',
        value: '.properties',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-15',
        type: 'extension',
        value: '.plist',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-5',
        type: 'extension',
        value: '.storyboard',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-6',
        type: 'extension',
        value: '.xib',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-7',
        type: 'extension',
        value: '.pbxproj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-8',
        type: 'extension',
        value: '.xcconfig',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-9',
        type: 'extension',
        value: '.entitlements',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-10',
        type: 'extension',
        value: '.mobileprovision',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-11',
        type: 'extension',
        value: '.p12',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-12',
        type: 'extension',
        value: '.cer',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-13',
        type: 'extension',
        value: '.keystore',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-14',
        type: 'extension',
        value: '.jks',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-15',
        type: 'extension',
        value: '.ipa',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-16',
        type: 'extension',
        value: '.apk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-17',
        type: 'extension',
        value: '.aab',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-exclusive-18',
        type: 'extension',
        value: '.aar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-16',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-17',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-18',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-19',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-common-20',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ext-lottie',
        type: 'extension',
        value: '.lottie',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ext-ttf',
        type: 'extension',
        value: '.ttf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ext-otf',
        type: 'extension',
        value: '.otf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ext-woff2',
        type: 'extension',
        value: '.woff2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ext-ktx2',
        type: 'extension',
        value: '.ktx2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ext-excalidraw',
        type: 'extension',
        value: '.excalidraw',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.mobile-app-dev-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ignore-7',
        type: 'extension',
        value: '.class',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ignore-8',
        type: 'extension',
        value: '.dex',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ignore-9',
        type: 'extension',
        value: '.o',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ignore-10',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.mobile-app-dev-ignore-11',
        type: 'extension',
        value: '.iml',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'CODE_DEVOPS',
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.cloud-native-sre',
    templateId: 'tpl_cloud_native_sre',
    targetIdentityIds: ['id.ops.sre'],
    name: t('服务器运维与故障复盘库'),
    summary: t(
      '覆盖Kubernetes集群编排清单、Terraform/Ansible脚本、Prometheus告警看板与生产巡检故障复盘'
    ),
    version: '1.0.0',
    persona: 'sre',
    category: 'office',
    naming_pattern: t('[服务名称]_[环境]_[用途]'),
    naming_template: `[{TAG:${concept('安全等级')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-容器与集群部署'),
        children: [{ name: t('K8s 部署清单') }, { name: t('Docker 镜像构建') }]
      },
      {
        name: t('02-基础设施自动化'),
        children: [{ name: t('Terraform 云资源脚本') }, { name: t('Ansible 批量剧本') }]
      },
      {
        name: t('03-监控与告警'),
        children: [{ name: t('Prometheus 告警规则') }, { name: t('Grafana 监控看板') }]
      },
      {
        name: t('04-自动发布流水线'),
        children: [{ name: t('流水线配置') }, { name: t('构建与发布脚本') }]
      },
      {
        name: t('05-巡检与故障复盘'),
        children: [{ name: t('例行巡检报告') }, { name: t('故障复盘记录') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.tf': 0.085,
      '.tfvars': 0.03,
      '.hcl': 0.01,
      '.yaml': 0.15,
      '.yml': 0.105,
      '.json': 0.065,
      '.toml': 0.015,
      '.ini': 0.015,
      '.conf': 0.035,
      '.cfg': 0.015,
      '.env': 0.015,
      '.properties': 0.01,
      '.sh': 0.085,
      '.bash': 0.01,
      '.ps1': 0.015,
      '.py': 0.05,
      '.j2': 0.015,
      '.tpl': 0.015,
      '.service': 0.01,
      '.sql': 0.02,
      '.log': 0.065,
      '.md': 0.045,
      '.txt': 0.01,
      '.pdf': 0.025,
      '.docx': 0.02,
      '.xlsx': 0.015,
      '.csv': 0.015,
      '.tgz': 0.01,
      '.gz': 0.01,
      '.zip': 0.015
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.cloud-native-sre-exclusive-1',
        type: 'extension',
        value: '.tf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-exclusive-2',
        type: 'extension',
        value: '.tfvars',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-exclusive-3',
        type: 'extension',
        value: '.hcl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-1',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-2',
        type: 'extension',
        value: '.yml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-3',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-4',
        type: 'extension',
        value: '.toml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-5',
        type: 'extension',
        value: '.ini',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-6',
        type: 'extension',
        value: '.conf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-7',
        type: 'extension',
        value: '.cfg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-8',
        type: 'extension',
        value: '.env',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-9',
        type: 'extension',
        value: '.properties',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-10',
        type: 'extension',
        value: '.sh',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-11',
        type: 'extension',
        value: '.bash',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-12',
        type: 'extension',
        value: '.ps1',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-13',
        type: 'extension',
        value: '.py',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-exclusive-4',
        type: 'extension',
        value: '.j2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-exclusive-5',
        type: 'extension',
        value: '.tpl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-exclusive-6',
        type: 'extension',
        value: '.service',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-14',
        type: 'extension',
        value: '.sql',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-15',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-16',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-17',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-18',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-19',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-20',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-21',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-22',
        type: 'extension',
        value: '.tgz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-23',
        type: 'extension',
        value: '.gz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-common-24',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.cloud-native-sre-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-ignore-6',
        type: 'extension',
        value: '.tfstate',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-ignore-7',
        type: 'extension',
        value: '.pem',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-ignore-8',
        type: 'extension',
        value: '.key',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-native-sre-ignore-9',
        type: 'extension',
        value: '.pfx',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'CODE_DEVOPS',
    aiOverrides: { extractPages: 3 },
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.supply-chain-logistics',
    templateId: 'tpl_supply_chain_logistics',
    targetIdentityIds: ['id.mgmt.supply_chain'],
    name: t('采购与仓库管理单据库'),
    summary: t(
      '包含供应商准入考核表、采购订单PO合同、来料IQC质检单、WMS实物盘点与国际货运报关凭单'
    ),
    version: '1.0.0',
    persona: 'logistics',
    category: 'office',
    naming_pattern: t('[供应商或项目]_[单据类型]'),
    naming_template: `[{TAG:${concept('合同票据细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-供应商管理'),
        children: [{ name: t('供应商名录与资质') }, { name: t('评审与考核记录') }]
      },
      {
        name: t('02-采购订单与合同'),
        children: [{ name: t('采购订单') }, { name: t('合同与对账单') }]
      },
      {
        name: t('03-收货与质检'),
        children: [{ name: t('入库验收单') }, { name: t('质检与退换记录') }]
      },
      {
        name: t('04-库存与盘点'),
        children: [{ name: t('库存台账') }, { name: t('盘点表与预警') }]
      },
      { name: t('05-物流与报关'), children: [{ name: t('运单与提单') }, { name: t('报关单据') }] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.xlsx': 0.23,
      '.xls': 0.05,
      '.et': 0.015,
      '.csv': 0.08,
      '.pdf': 0.22,
      '.docx': 0.09,
      '.doc': 0.03,
      '.wps': 0.01,
      '.pptx': 0.015,
      '.dps': 0.005,
      '.ofd': 0.04,
      '.jpg': 0.08,
      '.jpeg': 0.025,
      '.png': 0.045,
      '.tif': 0.015,
      '.tiff': 0.005,
      '.zip': 0.03,
      '.txt': 0.015
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.supply-chain-logistics-common-1',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-2',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-3',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-4',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-5',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-6',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-7',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-8',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-9',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-10',
        type: 'extension',
        value: '.dps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-11',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-12',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-13',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-14',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-15',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-16',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-17',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-common-18',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.supply-chain-logistics-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-ignore-5',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.supply-chain-logistics-ignore-6',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.study-abroad-application',
    templateId: 'tpl_study_abroad_application',
    targetIdentityIds: ['id.student.study_abroad'],
    name: t('留学申请与签证材料库'),
    summary: t(
      '专为出国留学学子规划，收录择校方案清单、语言标化成绩、个人陈述PS/推荐信RL、中英成绩单与签证面签资料'
    ),
    version: '1.0.0',
    persona: 'student',
    category: 'office',
    naming_pattern: t('[申请学校]_[材料名称]_[用途]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-选校与申请要求'),
        children: [{ name: t('目标学校清单') }, { name: t('专业与申请要求') }]
      },
      {
        name: t('02-考试成绩'),
        children: [{ name: t('语言考试成绩单') }, { name: t('备考资料与错题') }]
      },
      {
        name: t('03-申请文书'),
        children: [{ name: t('个人陈述与简历') }, { name: t('推荐信与研究计划') }]
      },
      {
        name: t('04-证明材料'),
        children: [{ name: t('成绩单与在读证明') }, { name: t('存款与资金证明') }]
      },
      {
        name: t('05-录取与签证'),
        children: [{ name: t('录取通知书') }, { name: t('签证表格与面签材料') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.pdf': 0.38,
      '.docx': 0.24,
      '.doc': 0.04,
      '.xlsx': 0.06,
      '.xls': 0.02,
      '.jpg': 0.08,
      '.jpeg': 0.03,
      '.png': 0.06,
      '.heic': 0.03,
      '.zip': 0.03,
      '.txt': 0.02,
      '.pptx': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.study-abroad-application-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-5',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-6',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-7',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-8',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-9',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-10',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-11',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-common-12',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.study-abroad-application-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-ignore-5',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-abroad-application-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['archive_vfs_parser', 'password_vault_cracker']
  },
  {
    id: 'builtin.workflow.desktop-declutter',
    templateId: 'tpl_desktop_declutter',
    targetIdentityIds: ['id.scene.desktop_declutter'],
    name: t('桌面文件快速整理'),
    summary: t(
      '专为电脑桌面设计，快速收纳今日待办、当前工作草稿、临时截图、安装包与历史旧桌面备份'
    ),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[内容主题]_[用途]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-今日急需处理'),
        children: [{ name: t('今天必做任务与急用文件') }, { name: t('临时备忘与待发材料') }]
      },
      {
        name: t('02-正在编辑的工作草稿'),
        children: [{ name: t('近期正在修改的文档表格') }, { name: t('未定稿方案与演示文稿') }]
      },
      {
        name: t('03-临时截图与参考图片'),
        conceptCodes: [concept('图片')],
        children: [
          {
            name: t('屏幕截图与聊天保存图片'),
            conceptCodes: [concept('截图'), concept('聊天'), concept('图片')]
          },
          {
            name: t('临时录屏与参考素材'),
            conceptCodes: [concept('录屏'), concept('参考图'), concept('素材')]
          }
        ]
      },
      {
        name: t('04-重要合同发票与证件'),
        conceptCodes: [concept('文档')],
        children: [
          {
            name: t('合同协议与报销电子发票'),
            conceptCodes: [concept('合同'), concept('发票'), concept('收据'), concept('对账单')]
          },
          {
            name: t('个人证件扫描与重要凭据'),
            conceptCodes: [concept('家庭证件')]
          }
        ]
      },
      {
        name: t('05-软件安装包与压缩包'),
        conceptCodes: [concept('安装包'), concept('压缩包')],
        children: [
          {
            name: t('软件安装程序与快捷方式'),
            conceptCodes: [concept('安装包'), concept('安装程序'), concept('快捷方式')]
          },
          {
            name: t('压缩包与已解压临时文件'),
            conceptCodes: [concept('压缩包')]
          }
        ]
      },
      { name: t('06-旧桌面历史打包存档'), children: [{ name: t('往期桌面文件集中封存') }] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.lnk': 0.131,
      '.url': 0.0273,
      '.docx': 0.12,
      '.doc': 0.0273,
      '.xlsx': 0.0764,
      '.xls': 0.0164,
      '.pptx': 0.0491,
      '.ppt': 0.0109,
      '.pdf': 0.1091,
      '.txt': 0.0382,
      '.csv': 0.0109,
      '.png': 0.0693,
      '.jpg': 0.0555,
      '.jpeg': 0.0173,
      '.gif': 0.007,
      '.webp': 0.007,
      '.bmp': 0.0035,
      '.mp4': 0.0273,
      '.mov': 0.0109,
      '.mp3': 0.0109,
      '.exe': 0.0491,
      '.msi': 0.0164,
      '.zip': 0.0655,
      '.rar': 0.0273,
      '.7z': 0.0164
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.desktop-declutter-common-0-lnk',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-0-url',
        type: 'extension',
        value: '.url',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-4',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-5',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-6',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-8',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-9',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-10',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-11',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-12',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-13',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-14',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-15',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-16',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-17',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-18',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-19',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-20',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-21',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-22',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-common-23',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.desktop-declutter-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-ignore-5',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-ignore-6',
        type: 'extension',
        value: '.ini',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-declutter-ignore-8',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: { videoQuotaMax: 16, audioAnalysisDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.downloads-triage',
    templateId: 'tpl_downloads_triage',
    targetIdentityIds: ['id.scene.downloads_triage'],
    name: t('下载文件夹自动分类'),
    summary: t(
      '根据介质与用途全景分流：软件安装程序、办公文档、图片影音、压缩归档包，并设立过期清理缓冲期'
    ),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[内容主题]_[来源或用途]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-软件安装包'),
        conceptCodes: [concept('安装包')],
        children: [
          {
            name: t('应用程序安装包'),
            conceptCodes: [concept('安装包'), concept('安装程序'), concept('程序')]
          },
          {
            name: t('驱动与系统补丁'),
            conceptCodes: [concept('驱动'), concept('系统维护'), concept('系统文件')]
          }
        ]
      },
      {
        name: t('02-文档与电子书'),
        conceptCodes: [concept('文档'), concept('电子书')],
        children: [
          {
            name: t('办公文档'),
            conceptCodes: [concept('办公'), concept('文档'), concept('表格'), concept('演示文稿')]
          },
          {
            name: t('电子书与说明书'),
            conceptCodes: [concept('电子书'), concept('论文')]
          }
        ]
      },
      {
        name: t('03-图片与音视频'),
        conceptCodes: [concept('图片'), concept('影音')],
        children: [
          {
            name: t('壁纸与素材图片'),
            conceptCodes: [
              concept('图片'),
              concept('设计素材'),
              concept('参考图'),
              concept('摄影照片')
            ]
          },
          {
            name: t('音乐与视频'),
            conceptCodes: [concept('音乐'), concept('音频'), concept('视频'), concept('影音')]
          }
        ]
      },
      {
        name: t('04-压缩包与镜像'),
        conceptCodes: [concept('压缩包'), concept('系统镜像')],
        children: [
          { name: t('压缩文件'), conceptCodes: [concept('压缩包')] },
          { name: t('光盘镜像'), conceptCodes: [concept('系统镜像')] }
        ]
      },
      {
        name: t('05-过期文件待清理'),
        children: [{ name: t('长期未用的旧下载') }, { name: t('重复下载与残留') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.exe': 0.0758,
      '.msi': 0.0324,
      '.dmg': 0.027,
      '.pkg': 0.0162,
      '.apk': 0.0216,
      '.deb': 0.0086,
      '.rpm': 0.0054,
      '.appimage': 0.0043,
      '.zip': 0.0979,
      '.rar': 0.0487,
      '.7z': 0.0324,
      '.tar': 0.0086,
      '.gz': 0.0086,
      '.tgz': 0.0043,
      '.xz': 0.0032,
      '.bz2': 0.0022,
      '.iso': 0.0162,
      '.img': 0.0032,
      '.pdf': 0.0866,
      '.docx': 0.0378,
      '.doc': 0.0108,
      '.xlsx': 0.0216,
      '.xls': 0.0054,
      '.pptx': 0.013,
      '.ppt': 0.0032,
      '.txt': 0.0162,
      '.csv': 0.0054,
      '.epub': 0.013,
      '.mobi': 0.0043,
      '.azw3': 0.0032,
      '.jpg': 0.0645,
      '.jpeg': 0.0214,
      '.png': 0.0501,
      '.gif': 0.0108,
      '.webp': 0.0108,
      '.bmp': 0.0022,
      '.svg': 0.0086,
      '.ico': 0.0032,
      '.mp4': 0.0682,
      '.mkv': 0.0216,
      '.avi': 0.0086,
      '.mov': 0.0108,
      '.wmv': 0.0043,
      '.webm': 0.0065,
      '.mp3': 0.0378,
      '.flac': 0.0108,
      '.wav': 0.0065,
      '.m4a': 0.0065,
      '.aac': 0.0043,
      '.torrent': 0.0054
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.downloads-triage-exclusive-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-exclusive-2',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-exclusive-3',
        type: 'extension',
        value: '.dmg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-exclusive-4',
        type: 'extension',
        value: '.pkg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-exclusive-5',
        type: 'extension',
        value: '.apk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-1',
        type: 'extension',
        value: '.deb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-2',
        type: 'extension',
        value: '.rpm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-3',
        type: 'extension',
        value: '.appimage',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-4',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-5',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-6',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-7',
        type: 'extension',
        value: '.tar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-8',
        type: 'extension',
        value: '.gz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-9',
        type: 'extension',
        value: '.tgz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-10',
        type: 'extension',
        value: '.xz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-11',
        type: 'extension',
        value: '.bz2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-12',
        type: 'extension',
        value: '.iso',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-13',
        type: 'extension',
        value: '.img',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-14',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-15',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-16',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-17',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-18',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-19',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-20',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-21',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-22',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-22-epub',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-22-mobi',
        type: 'extension',
        value: '.mobi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-22-azw3',
        type: 'extension',
        value: '.azw3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-23',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-24',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-25',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-26',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-27',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-28',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-29',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-30',
        type: 'extension',
        value: '.ico',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-31',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-32',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-33',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-34',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-35',
        type: 'extension',
        value: '.wmv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-36',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-37',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-38',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-39',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-40',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-41',
        type: 'extension',
        value: '.aac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-common-42',
        type: 'extension',
        value: '.torrent',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.downloads-triage-ignore-1',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-ignore-2',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-ignore-3',
        type: 'extension',
        value: '.partial',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-ignore-4',
        type: 'extension',
        value: '.aria2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-ignore-5',
        type: 'extension',
        value: '.downloading',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.downloads-triage-ignore-9',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'archive_vfs_parser',
      'password_vault_cracker'
    ]
  },
  {
    id: 'builtin.workflow.inbox-staging-universal',
    templateId: 'tpl_inbox_staging_universal',
    targetIdentityIds: [
      'id.scene.temporary_staging',
      'id.scene.voice_recordings_audio',
      'id.scene.scanned_documents',
      'id.scene.system_cache_appdata',
      'id.scene.chat_software_files',
      'id.scene.cross_device_transfer',
      'id.scene.screenshots_recordings',
      'id.scene.external_media_triage'
    ],
    name: t('个人文件收件箱与待办整理'),
    summary: t('基于GTD工作法建立收集箱、待行动、等待跟进、随时参考与冷归档全生命周期中转'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[事项主题]_[下一步动作]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-收件箱'), children: [] },
      { name: t('02-马上要办'), children: [] },
      { name: t('03-等人回复'), children: [] },
      { name: t('04-常用参考'), children: [] },
      { name: t('05-办完归档'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.docx': 0.1595,
      '.doc': 0.0266,
      '.xlsx': 0.101,
      '.xls': 0.0159,
      '.pptx': 0.0372,
      '.pdf': 0.1704,
      '.txt': 0.0904,
      '.md': 0.0266,
      '.csv': 0.0159,
      '.jpg': 0.0724,
      '.jpeg': 0.019,
      '.png': 0.0571,
      '.heic': 0.0114,
      '.zip': 0.0638,
      '.rar': 0.0159,
      '.7z': 0.0106,
      '.mp3': 0.0159,
      '.m4a': 0.0106,
      '.mp4': 0.0266,
      '.eml': 0.0319,
      '.msg': 0.0213
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.inbox-staging-universal-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-4',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-5',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-7',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-8',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-9',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-10',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-11',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-12',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-13',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-14',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-15',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-16',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-17',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-18',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-19',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-20',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-common-21',
        type: 'extension',
        value: '.msg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.inbox-staging-universal-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-ignore-5',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.inbox-staging-universal-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: {
      maxDocumentOcrItems: 5,
      extractPages: 5,
      enableOfficeCover: true,
      videoQuotaMax: 16
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.desktop-classic-classification',
    templateId: 'tpl_desktop_classic_classification',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.desktop_declutter'],
    name: t('桌面软件与文件分类整理'),
    summary: t(
      '针对电脑桌面高频堆积的应用快捷方式、各业务文档、临时截图素材与安装包进行物理实体功能分类'
    ),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[内容主题]_[用途]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-常用软件快捷方式'),
        conceptCodes: [concept('快捷方式'), concept('程序')],
        children: [
          {
            name: t('办公与聊天'),
            conceptCodes: [concept('办公'), concept('聊天'), concept('文档')]
          },
          {
            name: t('上网与下载工具'),
            conceptCodes: [concept('网络通信工具'), concept('工具应用')]
          },
          {
            name: t('设计与影音播放'),
            conceptCodes: [
              concept('设计稿'),
              concept('设计素材'),
              concept('多媒体音视频支持'),
              concept('影音')
            ]
          },
          {
            name: t('游戏娱乐'),
            conceptCodes: [concept('游戏娱乐')]
          },
          {
            name: t('系统小工具'),
            conceptCodes: [
              concept('系统维护'),
              concept('工具应用'),
              concept('数据加解密与安全运算'),
              concept('驱动'),
              concept('开发工具')
            ]
          }
        ]
      },
      {
        name: t('02-工作与个人文档'),
        conceptCodes: [concept('文档')],
        children: [
          {
            name: t('合同票据'),
            conceptCodes: [concept('合同'), concept('发票'), concept('收据'), concept('财务档案')]
          },
          {
            name: t('报表与总结'),
            conceptCodes: [concept('报表'), concept('表格'), concept('演示文稿')]
          },
          {
            name: t('证件与证明'),
            conceptCodes: [concept('家庭证件')]
          },
          {
            name: t('便签与备忘'),
            conceptCodes: [concept('备忘'), concept('个人笔记')]
          }
        ]
      },
      {
        name: t('03-截图与图片'),
        conceptCodes: [concept('图片')],
        children: [
          {
            name: t('屏幕截图与录屏'),
            conceptCodes: [concept('截图'), concept('录屏')]
          },
          {
            name: t('参考图片'),
            conceptCodes: [concept('参考图'), concept('设计素材'), concept('摄影照片')]
          }
        ]
      },
      {
        name: t('04-安装包与压缩包'),
        conceptCodes: [concept('安装包'), concept('压缩包')],
        children: [
          {
            name: t('软件安装包'),
            conceptCodes: [concept('安装包'), concept('安装程序')]
          },
          {
            name: t('压缩文件'),
            conceptCodes: [concept('压缩包')]
          }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.lnk': 0.1687,
      '.url': 0.0315,
      '.exe': 0.0578,
      '.msi': 0.0158,
      '.docx': 0.1105,
      '.doc': 0.021,
      '.xlsx': 0.0683,
      '.xls': 0.0126,
      '.pptx': 0.0473,
      '.ppt': 0.0084,
      '.pdf': 0.1,
      '.txt': 0.0315,
      '.csv': 0.0105,
      '.jpg': 0.0674,
      '.jpeg': 0.0174,
      '.png': 0.0555,
      '.gif': 0.008,
      '.webp': 0.008,
      '.bmp': 0.0032,
      '.mp4': 0.0231,
      '.mov': 0.0084,
      '.mkv': 0.0084,
      '.mp3': 0.0126,
      '.flac': 0.0053,
      '.zip': 0.0578,
      '.rar': 0.0263,
      '.7z': 0.0147
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.desktop-classic-classification-common-0-lnk',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-0-url',
        type: 'extension',
        value: '.url',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-2',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-3',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-4',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-5',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-6',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-7',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-8',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-9',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-10',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-11',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-12',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-13',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-14',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-15',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-16',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-17',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-18',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-19',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-20',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-21',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-22',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-23',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-24',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-common-25',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.desktop-classic-classification-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-ignore-5',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-ignore-6',
        type: 'extension',
        value: '.ini',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.desktop-classic-classification-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: { videoQuotaMax: 16, audioAnalysisDurationSec: 30 },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.qa-testing-asset-vault',
    templateId: 'tpl_qa_testing_asset_vault',
    targetIdentityIds: ['id.qa.tester'],
    name: t('软件测试用例与报告库'),
    summary: t('归档自动化测试脚本工程、手工用例脑图、Bug复现截图抓包、压测基准与版本准出清单'),
    version: '1.0.0',
    persona: 'qa',
    category: 'office',
    naming_pattern: t('[被测系统]_[测试内容]_[版本号]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-测试用例与脚本'),
        children: [
          { name: t('功能与界面测试用例') },
          { name: t('接口测试脚本') },
          { name: t('自动化测试工程') }
        ]
      },
      {
        name: t('02-测试计划与报告'),
        children: [{ name: t('测试计划与方案') }, { name: t('测试报告与总结') }]
      },
      {
        name: t('03-缺陷记录'),
        children: [
          { name: t('缺陷清单') },
          { name: t('复现截图与录屏') },
          { name: t('抓包与日志') }
        ]
      },
      {
        name: t('04-性能与安全测试'),
        children: [{ name: t('压测脚本与结果') }, { name: t('安全扫描报告') }]
      },
      {
        name: t('05-发布质量检查'),
        children: [{ name: t('上线检查清单') }, { name: t('版本质量统计') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.xlsx': 0.15,
      '.xls': 0.025,
      '.csv': 0.035,
      '.docx': 0.075,
      '.doc': 0.015,
      '.pdf': 0.075,
      '.md': 0.03,
      '.txt': 0.02,
      '.xmind': 0.02,
      '.jmx': 0.045,
      '.yaml': 0.045,
      '.yml': 0.025,
      '.json': 0.045,
      '.har': 0.025,
      '.pcap': 0.01,
      '.pcapng': 0.01,
      '.log': 0.045,
      '.png': 0.1,
      '.jpg': 0.03,
      '.jpeg': 0.01,
      '.mp4': 0.035,
      '.gif': 0.015,
      '.py': 0.035,
      '.js': 0.02,
      '.ts': 0.015,
      '.java': 0.012,
      '.feature': 0.008,
      '.robot': 0.006,
      '.side': 0.004,
      '.zip': 0.015
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-1',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-2',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-3',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-5',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-7',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-8',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-exclusive-1',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-9',
        type: 'extension',
        value: '.jmx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-10',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-11',
        type: 'extension',
        value: '.yml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-12',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-exclusive-2',
        type: 'extension',
        value: '.har',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-exclusive-3',
        type: 'extension',
        value: '.pcap',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-exclusive-4',
        type: 'extension',
        value: '.pcapng',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-13',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-14',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-15',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-16',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-17',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-18',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-19',
        type: 'extension',
        value: '.py',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-20',
        type: 'extension',
        value: '.js',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-21',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-22',
        type: 'extension',
        value: '.java',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-exclusive-5',
        type: 'extension',
        value: '.feature',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-exclusive-6',
        type: 'extension',
        value: '.robot',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-exclusive-7',
        type: 'extension',
        value: '.side',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-common-23',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.qa-testing-asset-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.qa-testing-asset-vault-ignore-6',
        type: 'extension',
        value: '.class',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: {
      ocrModelSize: 'small',
      enableOfficeCover: false,
      videoQuotaMax: 24,
      videoAsrDurationSec: 30
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.k12-education-vault',
    templateId: 'tpl_k12_education_vault',
    targetIdentityIds: ['id.life.k12_student_parent'],
    name: t('中小学学习资料与成长记录库'),
    summary: t('收纳语数英主科学科教辅、日常课后作业、错题重难点归纳、名师网课讲义与课外才艺考级'),
    version: '1.0.0',
    persona: 'parent',
    category: 'entertainment',
    naming_pattern: t('[科目]_[年级]_[资料主题]'),
    naming_template: `[{TAG:${concept('学科领域')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-学科教辅资料'),
        children: [
          { name: t('语文阅读与作文') },
          { name: t('数学练习与思维题') },
          { name: t('英语听力与阅读') }
        ]
      },
      {
        name: t('02-作业与错题'),
        children: [{ name: t('各科作业与试卷') }, { name: t('错题本与复习笔记') }]
      },
      { name: t('03-网课与课件'), children: [{ name: t('网课视频') }, { name: t('课件与讲义') }] },
      {
        name: t('04-兴趣与成长记录'),
        children: [{ name: t('书法绘画与考级') }, { name: t('体育与实践活动') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.21,
      '.docx': 0.11,
      '.doc': 0.03,
      '.pptx': 0.08,
      '.ppt': 0.015,
      '.xlsx': 0.035,
      '.jpg': 0.095,
      '.jpeg': 0.03,
      '.png': 0.055,
      '.heic': 0.015,
      '.mp4': 0.12,
      '.mkv': 0.015,
      '.avi': 0.008,
      '.mov': 0.01,
      '.mp3': 0.07,
      '.m4a': 0.02,
      '.wav': 0.01,
      '.flac': 0.005,
      '.zip': 0.03,
      '.rar': 0.015,
      '.epub': 0.012,
      '.txt': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.k12-education-vault-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-4',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-5',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-6',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-7',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-8',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-9',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-10',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-11',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-12',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-13',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-14',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-15',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-16',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-17',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-18',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-19',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-20',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-exclusive-1',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-common-21',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.k12-education-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-ignore-5',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-education-vault-ignore-7',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: {
      ocrModelSize: 'small',
      maxDocumentOcrItems: 10,
      extractPages: 5,
      videoQuotaMax: 24,
      videoAsrDurationSec: 30,
      audioAnalysisDurationSec: 90
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.k12-school-term-pipeline',
    templateId: 'tpl_k12_school_term_pipeline',
    targetIdentityIds: ['id.life.k12_student_parent'],
    name: t('学期学习计划与备考整理'),
    summary: t(
      '按学期生命周期分阶段管理：新学期规划课表、日常上课作业打卡、期中期末冲刺与寒暑假实践'
    ),
    version: '1.0.0',
    persona: 'parent',
    category: 'entertainment',
    naming_pattern: t('[科目]_[学期阶段]_[内容主题]'),
    naming_template: `[{TAG:${concept('学科领域')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-开学计划'),
        children: [{ name: t('学期计划与作息表') }, { name: t('课表与选课') }]
      },
      {
        name: t('02-日常学习'),
        children: [{ name: t('每日打卡与作业') }, { name: t('随堂练习') }]
      },
      {
        name: t('03-期中期末冲刺'),
        children: [{ name: t('复习提纲与模拟卷') }, { name: t('成绩单与总结') }]
      },
      {
        name: t('04-寒暑假'),
        children: [{ name: t('假期作业与实践') }, { name: t('假期阅读与拓展') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.27,
      '.docx': 0.17,
      '.doc': 0.035,
      '.xlsx': 0.11,
      '.xls': 0.02,
      '.pptx': 0.075,
      '.jpg': 0.11,
      '.jpeg': 0.03,
      '.png': 0.055,
      '.heic': 0.02,
      '.mp4': 0.04,
      '.mp3': 0.025,
      '.zip': 0.025,
      '.txt': 0.015
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-5',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-6',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-7',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-8',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-9',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-10',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-11',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-12',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-13',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-common-14',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.k12-school-term-pipeline-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-ignore-5',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.k12-school-term-pipeline-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: {
      ocrModelSize: 'small',
      maxDocumentOcrItems: 10,
      extractPages: 5,
      videoAsrDurationSec: 30,
      audioAnalysisDurationSec: 60
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.senior-life-archive',
    templateId: 'tpl_senior_life_archive',
    targetIdentityIds: ['id.life.senior_citizen'],
    name: t('长辈生活档案与家庭回忆录'),
    summary: t('家庭老照片数字化、历年体检病历单据、处方常用药品清单与经典戏曲养生音画库'),
    version: '1.0.0',
    persona: 'senior',
    category: 'entertainment',
    naming_pattern: t('[人物]_[场合或事项]_[年代]'),
    naming_template: `[{TAG:${concept('家庭生活细分')}}]{SMART_NAME}`,
    preset_directory_tree: [
      {
        name: t('01-家庭老照片与相册'),
        children: [{ name: t('全家福与亲友合影') }, { name: t('老照片扫描件') }]
      },
      {
        name: t('02-人生回忆与家族故事'),
        children: [{ name: t('口述历史与回忆文章') }, { name: t('家谱与老物件记录') }]
      },
      {
        name: t('03-戏曲老歌与养生'),
        children: [{ name: t('戏曲评书与老歌') }, { name: t('养生食谱与保健知识') }]
      },
      {
        name: t('04-证件与重要备忘'),
        children: [{ name: t('证件复印件') }, { name: t('重要事项备忘') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.jpg': 0.1997,
      '.jpeg': 0.0399,
      '.png': 0.0366,
      '.heic': 0.0167,
      '.bmp': 0.0067,
      '.tif': 0.0255,
      '.tiff': 0.0102,
      '.mp4': 0.0891,
      '.mov': 0.0255,
      '.avi': 0.0191,
      '.mkv': 0.0102,
      '.rmvb': 0.0153,
      '.rm': 0.0076,
      '.mp3': 0.1529,
      '.m4a': 0.0255,
      '.wav': 0.0153,
      '.flac': 0.0102,
      '.wma': 0.0127,
      '.pdf': 0.1527,
      '.docx': 0.0573,
      '.doc': 0.0191,
      '.txt': 0.0204,
      '.zip': 0.0318
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.senior-life-archive-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-5',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-6',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-7',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-8',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-9',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-10',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-11',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-12',
        type: 'extension',
        value: '.rmvb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-13',
        type: 'extension',
        value: '.rm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-14',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-15',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-16',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-17',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-18',
        type: 'extension',
        value: '.wma',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-19',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-20',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-21',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-22',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-common-23',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.senior-life-archive-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-ignore-5',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-ignore-6',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-life-archive-ignore-7',
        type: 'extension',
        value: '.lnk',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: {
      extractPages: 3,
      videoQuotaMax: 24,
      videoAsrDurationSec: 30,
      audioAnalysisDurationSec: 90
    },
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'archive_vfs_parser',
      'face_recognition_tool',
      'object_detection_pro'
    ],
    defaultLayout: 'all-row'
  },
  {
    id: 'builtin.workflow.senior-medical-care-pipeline',
    templateId: 'tpl_senior_medical_care_pipeline',
    targetIdentityIds: ['id.life.senior_citizen'],
    name: t('长辈就医与体检记录库'),
    summary: t('按就医挂号、门诊检查进行中、医保报销结算与年度随访长期建档全流程管理'),
    version: '1.0.0',
    persona: 'senior',
    category: 'entertainment',
    naming_pattern: t('[就诊人]_[医院或科室]_[报告或单据名称]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-看病前准备'),
        children: [{ name: t('病历与症状记录') }, { name: t('挂号凭证与预约单') }]
      },
      {
        name: t('02-检查与化验'),
        children: [{ name: t('检查报告单') }, { name: t('化验与影像结果') }]
      },
      {
        name: t('03-费用与报销'),
        children: [{ name: t('发票与费用清单') }, { name: t('医保报销回执') }]
      },
      {
        name: t('04-复诊与长期档案'),
        children: [{ name: t('复诊提醒与医嘱') }, { name: t('年度体检汇总') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.3972,
      '.jpg': 0.1648,
      '.jpeg': 0.0374,
      '.png': 0.0599,
      '.heic': 0.0374,
      '.docx': 0.07,
      '.doc': 0.035,
      '.xlsx': 0.0583,
      '.xls': 0.0233,
      '.ofd': 0.07,
      '.zip': 0.0233,
      '.dcm': 0.0117,
      '.dicom': 0.0117
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-3',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-4',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-5',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-6',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-7',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-8',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-9',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-10',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-common-11',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-exclusive-1',
        type: 'extension',
        value: '.dcm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-exclusive-2',
        type: 'extension',
        value: '.dicom',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-ignore-5',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.senior-medical-care-pipeline-ignore-6',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.office-docs',
    templateId: 'tpl_office_general_archive',
    targetIdentityIds: ['id.office.general_clerk'],
    name: t('行政办公资料库'),
    summary: t('收纳规范行政红头公文、办公物资盘点表、收发台账、日常报销发票与常用合同盖章审批件'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[部门]_[事项]_[文件种类]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{MOD:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-公文与函件'),
        children: [{ name: t('通知公告') }, { name: t('会议纪要') }, { name: t('往来函件') }]
      },
      {
        name: t('02-报表与台账'),
        children: [{ name: t('收发登记') }, { name: t('周报月报') }, { name: t('资产盘点') }]
      },
      {
        name: t('03-报销与付款'),
        children: [{ name: t('发票与报销单') }, { name: t('付款审批') }, { name: t('银行凭证') }]
      },
      {
        name: t('04-合同与用印'),
        children: [{ name: t('合同与协议') }, { name: t('常用合同模板') }, { name: t('用印登记') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.docx': 0.2,
      '.doc': 0.08,
      '.wps': 0.06,
      '.rtf': 0.01,
      '.xlsx': 0.12,
      '.xls': 0.05,
      '.et': 0.02,
      '.csv': 0.02,
      '.pptx': 0.06,
      '.ppt': 0.02,
      '.dps': 0.01,
      '.pdf': 0.18,
      '.ofd': 0.04,
      '.txt': 0.02,
      '.jpg': 0.06,
      '.jpeg': 0.02,
      '.png': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.office-docs-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-3',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-4',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-5',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-6',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-7',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-8',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-9',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-10',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-11',
        type: 'extension',
        value: '.dps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-12',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-13',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-14',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-15',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-16',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-common-17',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.office-docs-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-docs-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.office-document-dispatch-flow',
    templateId: 'tpl_office_document_dispatch_flow',
    targetIdentityIds: ['id.office.general_clerk', 'id.scene.personal_office_docs'],
    name: t('公文收发与督办'),
    summary: t('外来文书收文承办、领导批示传阅交办、在办催办督查与办结归档销号全流程'),
    version: '1.0.0',
    persona: 'clerk',
    category: 'office',
    naming_pattern: t('[单位]_[事项]_[文号]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-收文登记'),
        children: [{ name: t('外来公文') }, { name: t('登记与流转单') }, { name: t('待分办文件') }]
      },
      {
        name: t('02-批示交办'),
        children: [{ name: t('领导批示') }, { name: t('部门交办单') }, { name: t('传阅单') }]
      },
      {
        name: t('03-承办督办'),
        children: [{ name: t('在办事项') }, { name: t('催办提醒') }, { name: t('进度反馈') }]
      },
      {
        name: t('04-办结归档'),
        children: [{ name: t('本年办结') }, { name: t('往年归档') }, { name: t('办结清单') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.docx': 0.22,
      '.doc': 0.08,
      '.wps': 0.06,
      '.pdf': 0.2,
      '.ofd': 0.12,
      '.xlsx': 0.06,
      '.xls': 0.02,
      '.et': 0.01,
      '.csv': 0.01,
      '.jpg': 0.08,
      '.jpeg': 0.02,
      '.png': 0.04,
      '.tif': 0.05,
      '.tiff': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-3',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-4',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-5',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-6',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-7',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-8',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-9',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-10',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-11',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-12',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-13',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-common-14',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.office-document-dispatch-flow-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.office-document-dispatch-flow-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.household-dossier-vault',
    templateId: 'tpl_household_dossier_vault',
    targetIdentityIds: ['id.life.household_assets', 'id.scene.finance_tax_docs'],
    name: t('家庭重要文件保险箱'),
    summary: t('家庭核心成员身份户口簿、房产土地契税合同、医疗人身车险保单与水电账单分类留存'),
    version: '1.0.0',
    persona: 'general',
    category: 'entertainment',
    naming_pattern: t('[家庭成员]_[证件或单据名称]'),
    naming_template: `[{TAG:${concept('家庭生活细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-家人证件'),
        children: [
          { name: t('身份证与户口本') },
          { name: t('护照与通行证') },
          { name: t('结婚证与学历证') }
        ]
      },
      {
        name: t('02-房子相关'),
        children: [
          { name: t('房产证与购房合同') },
          { name: t('租房合同与押金条') },
          { name: t('房贷与契税单据') }
        ]
      },
      {
        name: t('03-保险保单'),
        children: [{ name: t('人身与医疗保险') }, { name: t('车险保单') }, { name: t('理赔凭证') }]
      },
      {
        name: t('04-缴费与银行单据'),
        children: [
          { name: t('水电燃气宽带缴费单') },
          { name: t('银行对账单') },
          { name: t('存款与理财凭证') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.4349,
      '.jpg': 0.0759,
      '.jpeg': 0.0228,
      '.png': 0.038,
      '.heic': 0.0228,
      '.tif': 0.0434,
      '.tiff': 0.0145,
      '.ofd': 0.0869,
      '.docx': 0.1159,
      '.doc': 0.029,
      '.xlsx': 0.0869,
      '.xls': 0.029
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.household-dossier-vault-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-3',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-4',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-5',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-6',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-7',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-8',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-9',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-10',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-11',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-common-12',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.household-dossier-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.household-dossier-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: ['password_vault_cracker']
  },
  {
    id: 'builtin.workflow.media-collector-vault',
    templateId: 'tpl_media_collector_vault',
    targetIdentityIds: [
      'id.media.collector_hoarder',
      'id.scene.movies_tv_collection',
      'id.scene.music_collection_vault'
    ],
    name: t('影音与电子书收藏库'),
    summary: t(
      '电视剧集按季收纳、高清电影原盘、无损Hi-Res音频专辑、电子书漫画与装机镜像工具分类仓储'
    ),
    version: '1.0.0',
    persona: 'collector',
    category: 'entertainment',
    naming_pattern: t('[作品名]_[季集或卷号]_[版本特色]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_[{TAG:${concept('画质等级')}}]`,
    preset_directory_tree: [
      {
        name: t('01-电影'),
        children: [{ name: t('高清电影') }, { name: t('蓝光原盘') }, { name: t('动画电影') }]
      },
      {
        name: t('02-剧集'),
        children: [{ name: t('国产剧') }, { name: t('欧美剧') }, { name: t('日韩剧') }]
      },
      {
        name: t('03-音乐'),
        children: [{ name: t('无损专辑') }, { name: t('普通歌曲') }, { name: t('有声书与播客') }]
      },
      {
        name: t('04-电子书与漫画'),
        children: [{ name: t('电子书') }, { name: t('漫画') }, { name: t('杂志') }]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.mkv': 0.14,
      '.mp4': 0.1,
      '.m2ts': 0.04,
      '.ts': 0.02,
      '.avi': 0.02,
      '.wmv': 0.01,
      '.mov': 0.02,
      '.flv': 0.01,
      '.webm': 0.01,
      '.rmvb': 0.02,
      '.iso': 0.06,
      '.flac': 0.09,
      '.ape': 0.02,
      '.wav': 0.02,
      '.dsf': 0.02,
      '.dff': 0.01,
      '.mp3': 0.06,
      '.m4a': 0.03,
      '.aac': 0.01,
      '.ogg': 0.01,
      '.wma': 0.01,
      '.opus': 0.01,
      '.epub': 0.05,
      '.mobi': 0.02,
      '.azw3': 0.02,
      '.pdf': 0.04,
      '.cbz': 0.02,
      '.cbr': 0.01,
      '.srt': 0.05,
      '.ass': 0.03,
      '.ssa': 0.01,
      '.nfo': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.media-collector-vault-common-1',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-2',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-1',
        type: 'extension',
        value: '.m2ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-3',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-4',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-5',
        type: 'extension',
        value: '.wmv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-6',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-7',
        type: 'extension',
        value: '.flv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-8',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-9',
        type: 'extension',
        value: '.rmvb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-2',
        type: 'extension',
        value: '.iso',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-10',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-3',
        type: 'extension',
        value: '.ape',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-11',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-4',
        type: 'extension',
        value: '.dsf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-5',
        type: 'extension',
        value: '.dff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-12',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-13',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-14',
        type: 'extension',
        value: '.aac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-15',
        type: 'extension',
        value: '.ogg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-16',
        type: 'extension',
        value: '.wma',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-6',
        type: 'extension',
        value: '.opus',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-7',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-8',
        type: 'extension',
        value: '.mobi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-9',
        type: 'extension',
        value: '.azw3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-17',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-10',
        type: 'extension',
        value: '.cbz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-11',
        type: 'extension',
        value: '.cbr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-common-18',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-12',
        type: 'extension',
        value: '.ass',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-13',
        type: 'extension',
        value: '.ssa',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-exclusive-14',
        type: 'extension',
        value: '.nfo',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.media-collector-vault-ignore-3',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-ignore-5',
        type: 'extension',
        value: '.torrent',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-ignore-6',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-ignore-7',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-ignore-9',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.media-collector-vault-ignore-10',
        type: 'extension',
        value: '.scr',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'VIDEO_CREATOR',
    aiOverrides: { extractPages: 5, audioAnalysisDurationSec: 120 },
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'archive_vfs_parser',
      'face_recognition_tool',
      'object_detection_pro'
    ],
    mediaFlags: { tsAsVideo: true }
  },
  {
    id: 'builtin.workflow.code-asset-vault',
    templateId: 'tpl_code_asset_vault',
    targetIdentityIds: [
      'id.dev.frontend',
      'id.dev.backend',
      'id.dev.fullstack',
      'id.dev.mobile',
      'id.student.self_learner'
    ],
    name: t('脚手架与代码组件库'),
    summary: t(
      '收纳前后端全栈Starter脚手架、通用UI组件库、工具函数封装、Docker配置及自动化运维脚本'
    ),
    version: '1.0.0',
    persona: 'engineer',
    category: 'office',
    naming_pattern: t('[技术栈]_[组件功能]_[适用场景]'),
    naming_template: `[{TAG:${concept('源代码细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-项目脚手架'),
        children: [
          { name: t('前端起步模板') },
          { name: t('后端服务模板') },
          { name: t('命令行工具模板') }
        ]
      },
      {
        name: t('02-公共组件'),
        children: [{ name: t('界面组件') }, { name: t('工具函数') }, { name: t('接口封装') }]
      },
      {
        name: t('03-环境配置'),
        children: [
          { name: t('容器与部署配置') },
          { name: t('编辑器配置') },
          { name: t('终端配置') }
        ]
      },
      {
        name: t('04-实用脚本'),
        children: [
          { name: t('批处理脚本') },
          { name: t('自动化运维脚本') },
          { name: t('数据转换脚本') }
        ]
      }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.ts': 0.1,
      '.tsx': 0.06,
      '.js': 0.08,
      '.jsx': 0.03,
      '.mjs': 0.01,
      '.vue': 0.04,
      '.py': 0.1,
      '.go': 0.05,
      '.rs': 0.04,
      '.java': 0.05,
      '.kt': 0.01,
      '.c': 0.02,
      '.h': 0.02,
      '.cpp': 0.03,
      '.cs': 0.02,
      '.rb': 0.01,
      '.php': 0.02,
      '.sh': 0.04,
      '.ps1': 0.01,
      '.bat': 0.01,
      '.sql': 0.03,
      '.json': 0.06,
      '.yaml': 0.03,
      '.yml': 0.02,
      '.toml': 0.01,
      '.ini': 0.01,
      '.xml': 0.01,
      '.md': 0.03,
      '.html': 0.02,
      '.css': 0.02,
      '.scss': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.code-asset-vault-common-1',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-2',
        type: 'extension',
        value: '.tsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-3',
        type: 'extension',
        value: '.js',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-4',
        type: 'extension',
        value: '.jsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-5',
        type: 'extension',
        value: '.mjs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-6',
        type: 'extension',
        value: '.vue',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-7',
        type: 'extension',
        value: '.py',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-8',
        type: 'extension',
        value: '.go',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-9',
        type: 'extension',
        value: '.rs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-10',
        type: 'extension',
        value: '.java',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-exclusive-1',
        type: 'extension',
        value: '.kt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-11',
        type: 'extension',
        value: '.c',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-exclusive-2',
        type: 'extension',
        value: '.h',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-12',
        type: 'extension',
        value: '.cpp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-13',
        type: 'extension',
        value: '.cs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-14',
        type: 'extension',
        value: '.rb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-15',
        type: 'extension',
        value: '.php',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-16',
        type: 'extension',
        value: '.sh',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-17',
        type: 'extension',
        value: '.ps1',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-18',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-19',
        type: 'extension',
        value: '.sql',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-20',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-21',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-22',
        type: 'extension',
        value: '.yml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-23',
        type: 'extension',
        value: '.toml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-24',
        type: 'extension',
        value: '.ini',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-25',
        type: 'extension',
        value: '.xml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-26',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-27',
        type: 'extension',
        value: '.html',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-28',
        type: 'extension',
        value: '.css',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-common-29',
        type: 'extension',
        value: '.scss',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.code-asset-vault-ignore-1',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-7',
        type: 'extension',
        value: '.pyc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-8',
        type: 'extension',
        value: '.class',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-9',
        type: 'extension',
        value: '.o',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-10',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-11',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-12',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-13',
        type: 'extension',
        value: '.so',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.code-asset-vault-ignore-14',
        type: 'extension',
        value: '.map',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'CODE_DEVOPS',
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.system-cache-appdata-vault',
    templateId: 'tpl_system_cache_appdata_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.system_cache_appdata'],
    name: t('软件日志与临时缓存整理'),
    summary: t('针对应用运行日志、崩溃转储Dump、解压临时缓存与历史未删残留的分类隔离体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[软件名]_[产生场景]'),
    naming_template: `[{TAG:${concept('系统文件细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-软件运行日志'), children: [] },
      { name: t('02-崩溃与错误记录'), children: [] },
      { name: t('03-临时文件与缓存'), children: [] },
      { name: t('04-过期备份残留'), children: [] },
      { name: t('05-确认后可删除'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.log': 0.3,
      '.dump': 0.06,
      '.dmp': 0.08,
      '.tmp': 0.14,
      '.temp': 0.08,
      '.cache': 0.1,
      '.bak': 0.08,
      '.old': 0.04,
      '.swp': 0.02,
      '.part': 0.03,
      '.crdownload': 0.03,
      '.chk': 0.02,
      '.etl': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.system-cache-appdata-vault-exclusive-1',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-exclusive-2',
        type: 'extension',
        value: '.dump',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-exclusive-3',
        type: 'extension',
        value: '.dmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-common-1',
        type: 'extension',
        value: '.tmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-common-2',
        type: 'extension',
        value: '.temp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-common-3',
        type: 'extension',
        value: '.cache',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-exclusive-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-exclusive-5',
        type: 'extension',
        value: '.old',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-common-4',
        type: 'extension',
        value: '.swp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-common-5',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-common-6',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-exclusive-6',
        type: 'extension',
        value: '.chk',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-exclusive-7',
        type: 'extension',
        value: '.etl',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.system-cache-appdata-vault-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-ignore-2',
        type: 'extension',
        value: '.dll',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-ignore-3',
        type: 'extension',
        value: '.sys',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.system-cache-appdata-vault-ignore-4',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'CODE_DEVOPS',
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.chat-software-vault',
    templateId: 'tpl_chat_software_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.chat_software_files'],
    name: t('聊天接收文件库'),
    summary: t('针对微信WeChat Files、QQ、钉钉接收文档、发票、音视频与压缩包的结构化收敛体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[文件主题]_[相关人或群]_[用途]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-文档与表格'), children: [] },
      { name: t('02-图片'), children: [] },
      { name: t('03-视频与语音'), children: [] },
      { name: t('04-压缩包'), children: [] },
      { name: t('05-待处理暂存'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.pdf': 0.1364,
      '.docx': 0.1362,
      '.doc': 0.0454,
      '.xlsx': 0.0908,
      '.xls': 0.0227,
      '.pptx': 0.0568,
      '.ppt': 0.0114,
      '.wps': 0.0227,
      '.txt': 0.0227,
      '.ofd': 0.0114,
      '.jpg': 0.0613,
      '.jpeg': 0.0184,
      '.png': 0.049,
      '.gif': 0.0123,
      '.webp': 0.0062,
      '.heic': 0.0123,
      '.mp4': 0.0681,
      '.mov': 0.0227,
      '.avi': 0.0114,
      '.mp3': 0.0227,
      '.m4a': 0.0227,
      '.amr': 0.0114,
      '.zip': 0.0568,
      '.rar': 0.0341,
      '.7z': 0.0114,
      '.apk': 0.0227
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.chat-software-vault-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-5',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-6',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-7',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-8',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-9',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-10',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-11',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-12',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-13',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-14',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-15',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-16',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-17',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-18',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-19',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-20',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-21',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-22',
        type: 'extension',
        value: '.amr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-23',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-24',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-common-25',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-exclusive-1',
        type: 'extension',
        value: '.apk',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.chat-software-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-ignore-8',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-ignore-9',
        type: 'extension',
        value: '.scr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.chat-software-vault-ignore-10',
        type: 'extension',
        value: '.bat',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: { maxDocumentOcrItems: 5, videoQuotaMax: 16 },
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'archive_vfs_parser',
      'password_vault_cracker'
    ]
  },
  {
    id: 'builtin.workflow.cross-device-transfer-vault',
    templateId: 'tpl_cross_device_transfer_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.cross_device_transfer'],
    name: t('手机电脑互传中转站'),
    summary: t('针对手机通过AirDrop、局域网快传传到电脑的照片、录音备忘与单据的中转分类体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[内容]_[来源设备]_[用途]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-手机照片与视频'), children: [] },
      { name: t('02-手机录音'), children: [] },
      { name: t('03-手机扫描的单据'), children: [] },
      { name: t('04-电脑发往手机'), children: [] },
      { name: t('05-临时中转暂存'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.jpg': 0.0608,
      '.jpeg': 0.0152,
      '.png': 0.0304,
      '.heic': 0.038,
      '.heif': 0.0076,
      '.gif': 0.0038,
      '.webp': 0.0038,
      '.mp4': 0.1741,
      '.mov': 0.0869,
      '.3gp': 0.0145,
      '.m4v': 0.0145,
      '.mp3': 0.0434,
      '.m4a': 0.0579,
      '.aac': 0.0145,
      '.amr': 0.029,
      '.wav': 0.029,
      '.ogg': 0.0145,
      '.pdf': 0.0869,
      '.docx': 0.0579,
      '.xlsx': 0.029,
      '.pptx': 0.0145,
      '.txt': 0.0145,
      '.zip': 0.0724,
      '.rar': 0.029,
      '.7z': 0.0145,
      '.apk': 0.0434
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-exclusive-1',
        type: 'extension',
        value: '.heif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-5',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-6',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-7',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-8',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-exclusive-2',
        type: 'extension',
        value: '.3gp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-exclusive-3',
        type: 'extension',
        value: '.m4v',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-9',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-10',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-11',
        type: 'extension',
        value: '.aac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-12',
        type: 'extension',
        value: '.amr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-13',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-14',
        type: 'extension',
        value: '.ogg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-15',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-16',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-17',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-18',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-19',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-20',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-21',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-common-22',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-exclusive-4',
        type: 'extension',
        value: '.apk',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.cross-device-transfer-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cross-device-transfer-vault-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw', 'archive_vfs_parser'],
    defaultLayout: 'all-row'
  },
  {
    id: 'builtin.workflow.screenshots-screenrecord-vault',
    templateId: 'tpl_screenshots_screenrecord_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.screenshots_recordings'],
    name: t('截图与录屏库'),
    summary: t('针对快捷键截图、微信截图、Snipaste与录屏素材的按用途分流归档体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[界面或软件]_[关键内容]_[用途]'),
    naming_template: `[{TAG:${concept('截图细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-聊天与沟通截图'), children: [] },
      { name: t('02-网页与资料截图'), children: [] },
      { name: t('03-操作演示录屏'), children: [] },
      { name: t('04-报错与问题记录'), children: [] },
      { name: t('05-看完可删的临时截图'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.png': 0.36,
      '.jpg': 0.22,
      '.webp': 0.06,
      '.gif': 0.06,
      '.mp4': 0.18,
      '.mkv': 0.06,
      '.mov': 0.06
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-10',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-11',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-1',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-2',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-3',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-4',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-5',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-6',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-7',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-8',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-common-9',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.screenshots-screenrecord-vault-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: {
      maxDocumentOcrItems: 5,
      extractPages: 3,
      videoQuotaMax: 32,
      videoAsrDurationSec: 45,
      videoAnalyzeDurationSec: 10800
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.scratchpad-drafts-vault',
    templateId: 'tpl_scratchpad_drafts_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.scratchpad_drafts'],
    name: t('草稿与便签收纳箱'),
    summary: t('针对散落的新建文本文档、未命名表格、副本文件与随手记事草稿的收敛急救体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[主题]_[要点]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{MOD:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-随手记的便签'), children: [] },
      { name: t('02-写了一半的草稿'), children: [] },
      { name: t('03-摘抄与素材'), children: [] },
      { name: t('04-写完待归档'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.txt': 0.2731,
      '.md': 0.1637,
      '.markdown': 0.0109,
      '.rtf': 0.0327,
      '.docx': 0.2401,
      '.doc': 0.0655,
      '.wps': 0.0545,
      '.png': 0.0832,
      '.jpg': 0.0555,
      '.jpeg': 0.0208
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-1',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-2',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-exclusive-1',
        type: 'extension',
        value: '.markdown',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-3',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-5',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-6',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-7',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-8',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-common-9',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scratchpad-drafts-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { enableOfficeCover: false, maxDocumentOcrItems: 3, videoQuotaMax: 8 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.external-storage-vault',
    templateId: 'tpl_external_storage_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.external_media_triage'],
    name: t('U盘与移动硬盘整理'),
    summary: t('针对从他人U盘、移动硬盘或相机卡拷出的临时散乱数据文件夹的分流体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'entertainment',
    naming_pattern: t('[内容主题]_[用途]_[来源]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-随身办公文档'), children: [] },
      { name: t('02-照片与视频'), children: [] },
      { name: t('03-便携软件工具'), children: [] },
      { name: t('04-系统安装盘'), children: [] },
      { name: t('05-旧文件暂存'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
    extensionWeights: {
      '.pdf': 0.0879,
      '.docx': 0.0874,
      '.doc': 0.0327,
      '.xlsx': 0.0545,
      '.xls': 0.0218,
      '.pptx': 0.0436,
      '.ppt': 0.0109,
      '.wps': 0.0218,
      '.txt': 0.0218,
      '.jpg': 0.0694,
      '.jpeg': 0.0208,
      '.png': 0.0346,
      '.gif': 0.007,
      '.bmp': 0.007,
      '.webp': 0.007,
      '.heic': 0.0138,
      '.mp4': 0.0874,
      '.mov': 0.0327,
      '.avi': 0.0218,
      '.mkv': 0.0218,
      '.wmv': 0.0109,
      '.3gp': 0.0109,
      '.mp3': 0.0327,
      '.m4a': 0.0109,
      '.wav': 0.0109,
      '.flac': 0.0109,
      '.zip': 0.0545,
      '.rar': 0.0327,
      '.7z': 0.0109,
      '.exe': 0.0327,
      '.msi': 0.0109,
      '.iso': 0.0218,
      '.img': 0.0109,
      '.epub': 0.0109,
      '.mobi': 0.0109,
      '.apk': 0.0109
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.external-storage-vault-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-4',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-5',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-6',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-7',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-8',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-9',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-10',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-11',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-12',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-13',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-14',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-15',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-16',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-17',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-18',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-19',
        type: 'extension',
        value: '.avi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-20',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-21',
        type: 'extension',
        value: '.wmv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-exclusive-1',
        type: 'extension',
        value: '.3gp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-22',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-23',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-24',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-25',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-26',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-27',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-28',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-29',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-30',
        type: 'extension',
        value: '.msi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-31',
        type: 'extension',
        value: '.iso',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-common-32',
        type: 'extension',
        value: '.img',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-exclusive-2',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-exclusive-3',
        type: 'extension',
        value: '.mobi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-exclusive-4',
        type: 'extension',
        value: '.apk',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.external-storage-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-ignore-7',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.external-storage-vault-ignore-8',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: { maxDocumentOcrItems: 5, extractPages: 5 },
    enabledWorkspacePlugins: [
      'asr_sensevoice_onnx',
      'perception_nsfw',
      'archive_vfs_parser',
      'password_vault_cracker'
    ]
  },
  {
    id: 'builtin.workflow.scanned-documents-vault',
    templateId: 'tpl_scanned_documents_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.scanned_documents'],
    name: t('扫描与翻拍文件库'),
    summary: t('针对手机扫描全能王PDF、证件翻拍、合同盖章件与报销发票的数字化归档体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[单据名称]_[归属人]'),
    naming_template: `[{TAG:${concept('合同票据细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-证件扫描'), children: [] },
      { name: t('02-合同与协议扫描'), children: [] },
      { name: t('03-发票与票据'), children: [] },
      { name: t('04-书信与资料翻拍'), children: [] },
      { name: t('05-待识别文字的文件'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.pdf': 0.5551,
      '.jpg': 0.0679,
      '.jpeg': 0.0169,
      '.png': 0.0408,
      '.tif': 0.1269,
      '.tiff': 0.0475,
      '.bmp': 0.0068,
      '.heic': 0.0271,
      '.ofd': 0.111
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.scanned-documents-vault-common-9',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-4',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-5',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-6',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-7',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-common-8',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.scanned-documents-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.scanned-documents-vault-ignore-6',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    aiOverrides: { maxDocumentOcrItems: 20, extractPages: 15, videoQuotaMax: 8 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.docs-office-vault',
    templateId: 'tpl_docs_office_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.personal_office_docs'],
    name: t('个人工作文档库'),
    summary: t('针对个人Documents文档库中沉淀的日常办公文件的高效分类收纳体系'),
    version: '1.0.0',
    persona: 'general',
    category: 'office',
    naming_pattern: t('[所属项目]_[文档主题]_[用途]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{MOD:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-合同与协议'), children: [] },
      { name: t('02-方案与汇报'), children: [] },
      { name: t('03-表格与数据'), children: [] },
      { name: t('04-制度与参考资料'), children: [] },
      { name: t('05-草稿与待办'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.docx': 0.24,
      '.doc': 0.08,
      '.xlsx': 0.14,
      '.xls': 0.04,
      '.pptx': 0.1,
      '.ppt': 0.03,
      '.pdf': 0.16,
      '.wps': 0.06,
      '.et': 0.02,
      '.dps': 0.01,
      '.csv': 0.03,
      '.txt': 0.03,
      '.rtf': 0.02,
      '.ofd': 0.04
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.docs-office-vault-common-1',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-2',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-4',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-5',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-6',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-8',
        type: 'extension',
        value: '.wps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-9',
        type: 'extension',
        value: '.et',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-10',
        type: 'extension',
        value: '.dps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-11',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-12',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-13',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-common-14',
        type: 'extension',
        value: '.ofd',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.docs-office-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-office-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.docs-study-research-vault',
    templateId: 'tpl_docs_study_research_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.study_research_docs'],
    name: t('学习与科研资料库'),
    summary: t('针对学生、自学者与科研人员课程讲义、电子书、学术论文与练习题库的归集体系'),
    version: '1.0.0',
    persona: 'researcher',
    category: 'office',
    naming_pattern: t('[课题或课程]_[资料主题]_[作者或出处]'),
    naming_template: `[{TAG:${concept('学科领域')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      { name: t('01-课程与教材'), children: [] },
      { name: t('02-学习笔记'), children: [] },
      { name: t('03-论文与文献'), children: [] },
      { name: t('04-题目与练习'), children: [] },
      { name: t('05-课题与研究报告'), children: [] }
    ],
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    extensionWeights: {
      '.pdf': 0.34,
      '.docx': 0.08,
      '.doc': 0.02,
      '.pptx': 0.06,
      '.ppt': 0.01,
      '.xlsx': 0.04,
      '.xls': 0.01,
      '.csv': 0.02,
      '.md': 0.07,
      '.txt': 0.03,
      '.epub': 0.05,
      '.mobi': 0.01,
      '.azw3': 0.01,
      '.djvu': 0.02,
      '.caj': 0.08,
      '.bib': 0.02,
      '.ris': 0.01,
      '.nbib': 0.01,
      '.tex': 0.03,
      '.ipynb': 0.04,
      '.py': 0.03,
      '.r': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.docs-study-research-vault-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-3',
        type: 'extension',
        value: '.doc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-4',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-5',
        type: 'extension',
        value: '.ppt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-6',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-7',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-8',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-9',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-10',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-1',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-2',
        type: 'extension',
        value: '.mobi',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-3',
        type: 'extension',
        value: '.azw3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-4',
        type: 'extension',
        value: '.djvu',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-5',
        type: 'extension',
        value: '.caj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-6',
        type: 'extension',
        value: '.bib',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-7',
        type: 'extension',
        value: '.ris',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-8',
        type: 'extension',
        value: '.nbib',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-9',
        type: 'extension',
        value: '.tex',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-exclusive-10',
        type: 'extension',
        value: '.ipynb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-11',
        type: 'extension',
        value: '.py',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-common-12',
        type: 'extension',
        value: '.r',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.docs-study-research-vault-ignore-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-ignore-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-ignore-6',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.docs-study-research-vault-ignore-8',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: { videoQuotaMax: 8, maxDocumentOcrItems: 10, extractPages: 10 },
    enabledWorkspacePlugins: []
  },
  {
    id: 'builtin.workflow.renovation-project',
    templateId: 'tpl_renovation_project',
    targetIdentityIds: ['id.eng.architect', 'id.life.homemaker', 'id.life.household_assets'],
    name: t('家装装修工程全流程管理'),
    summary: t('从量房设计、预算合同到施工验收与入住保修的装修全过程档案'),
    version: '1.0.0',
    persona: t('正在装修或翻新房屋的业主与家装项目经理'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-量房与原始图纸'),
        children: [
          { name: t('原始户型图CAD') },
          { name: t('量房手稿与照片') },
          { name: t('承重与水电点位') }
        ]
      },
      {
        name: t('02-设计方案与效果图'),
        children: [
          { name: t('平面布局方案') },
          { name: t('效果图渲染') },
          { name: t('风格参考与灵感') },
          { name: t('软装搭配方案') }
        ]
      },
      {
        name: t('03-预算报价与合同'),
        children: [
          { name: t('装修公司报价单') },
          { name: t('主材辅材清单') },
          { name: t('施工合同与增项') },
          { name: t('付款节点记录') }
        ]
      },
      {
        name: t('04-施工进度与现场'),
        children: [
          { name: t('拆改与水电') },
          { name: t('泥木油施工') },
          { name: t('隐蔽工程留档') },
          { name: t('安装与收尾') }
        ]
      },
      {
        name: t('05-验收与整改'),
        children: [
          { name: t('分项验收单') },
          { name: t('问题整改记录') },
          { name: t('环保检测报告') }
        ]
      },
      {
        name: t('06-入住与保修'),
        children: [
          { name: t('保修卡与说明书') },
          { name: t('家电家具发票') },
          { name: t('物业与钥匙交接') }
        ]
      }
    ],
    extensionWeights: {
      '.dwg': 0.114,
      '.dxf': 0.0285,
      '.3ds': 0.019,
      '.skp': 0.019,
      '.pdf': 0.133,
      '.xlsx': 0.1235,
      '.docx': 0.0855,
      '.jpg': 0.1615,
      '.jpeg': 0.0285,
      '.png': 0.0855,
      '.heic': 0.0285,
      '.mp4': 0.057,
      '.mov': 0.0285,
      '.txt': 0.019,
      '.zip': 0.019,
      '.ifc': 0.005,
      '.glb': 0.005,
      '.gltf': 0.005,
      '.obj': 0.005,
      '.fbx': 0.005,
      '.blend': 0.005,
      '.step': 0.005,
      '.stp': 0.005,
      '.igs': 0.005,
      '.iges': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.renovation-project-exclusive-1',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-exclusive-2',
        type: 'extension',
        value: '.dxf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-exclusive-3',
        type: 'extension',
        value: '.3ds',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-exclusive-4',
        type: 'extension',
        value: '.skp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-2',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-3',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-5',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-6',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-7',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-8',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-9',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-10',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-common-11',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-ifc',
        type: 'extension',
        value: '.ifc',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-glb',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-gltf',
        type: 'extension',
        value: '.gltf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-obj',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-fbx',
        type: 'extension',
        value: '.fbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-blend',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-step',
        type: 'extension',
        value: '.step',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-stp',
        type: 'extension',
        value: '.stp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-igs',
        type: 'extension',
        value: '.igs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ext-iges',
        type: 'extension',
        value: '.iges',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.renovation-project-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ignore-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.renovation-project-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    enabledWorkspacePlugins: ['perception_nsfw', 'archive_vfs_parser', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.visual-appreciation-vault',
    templateId: 'tpl_visual_appreciation_vault',
    targetIdentityIds: ['id.media.collector_hoarder', 'id.scene.personal_photos_album'],
    name: t('图片欣赏与灵感收藏库'),
    summary: t('壁纸、插画、AI出图、同人图等纯欣赏收藏图片的统一图墙归档'),
    version: '1.0.0',
    persona: t('收藏壁纸插画、AI生成图与灵感素材的视觉爱好者'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-壁纸与桌面'),
        children: [{ name: t('电脑壁纸') }, { name: t('手机壁纸') }, { name: t('多屏与超宽') }]
      },
      {
        name: t('02-插画与原画欣赏'),
        children: [{ name: t('CG与概念图') }, { name: t('同人插画') }, { name: t('画师作品集') }]
      },
      {
        name: t('03-AI生成图'),
        children: [
          { name: t('文生图成品') },
          { name: t('图生图与重绘') },
          { name: t('提示词与参数') }
        ]
      },
      {
        name: t('04-摄影与风光欣赏'),
        children: [{ name: t('风光大片') }, { name: t('人像写真欣赏') }, { name: t('城市与建筑') }]
      },
      {
        name: t('05-灵感素材与拼贴'),
        children: [
          { name: t('配色与纹理') },
          { name: t('排版与构图参考') },
          { name: t('moodboard情绪板') }
        ]
      }
    ],
    extensionWeights: {
      '.png': 0.34,
      '.jpg': 0.3,
      '.jpeg': 0.12,
      '.webp': 0.09,
      '.gif': 0.04,
      '.bmp': 0.02,
      '.jfif': 0.02,
      '.avif': 0.02,
      '.tif': 0.02,
      '.tiff': 0.01,
      '.heic': 0.01,
      '.svg': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-1',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-3',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-4',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-9',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-10',
        type: 'extension',
        value: '.bmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-11',
        type: 'extension',
        value: '.jfif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-12',
        type: 'extension',
        value: '.avif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-5',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-6',
        type: 'extension',
        value: '.tif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-7',
        type: 'extension',
        value: '.tiff',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-common-8',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.visual-appreciation-vault-ignore-1',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-ignore-2',
        type: 'extension',
        value: '.clip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-ignore-3',
        type: 'extension',
        value: '.sai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-ignore-4',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-ignore-5',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-ignore-6',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.visual-appreciation-vault-ignore-7',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.career-jobhunt-portfolio',
    templateId: 'tpl_career_jobhunt_portfolio',
    targetIdentityIds: ['id.office.general_clerk', 'id.student.grad'],
    name: t('求职与职业发展档案'),
    summary: t('简历多版本、作品集、面试复盘与Offer对比的职业跃迁档案'),
    version: '1.0.0',
    persona: t('正在求职或规划职业发展的职场人'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{MOD:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-简历多版本'),
        children: [{ name: t('通用版简历') }, { name: t('定向投递版') }, { name: t('中英文双语') }]
      },
      {
        name: t('02-作品集'),
        children: [{ name: t('项目案例') }, { name: t('设计作品') }, { name: t('代码与仓库') }]
      },
      {
        name: t('03-岗位与JD存档'),
        children: [{ name: t('目标公司') }, { name: t('岗位JD截图') }, { name: t('投递记录') }]
      },
      {
        name: t('04-面试复盘'),
        children: [{ name: t('一面二面') }, { name: t('笔试题') }, { name: t('复盘笔记') }]
      },
      {
        name: t('05-Offer与薪酬对比'),
        children: [{ name: t('Offer扫描件') }, { name: t('薪酬对比表') }, { name: t('谈判记录') }]
      },
      {
        name: t('06-背调与入职材料'),
        children: [{ name: t('背调授权') }, { name: t('学历证明') }, { name: t('入职材料') }]
      }
    ],
    extensionWeights: {
      '.pdf': 0.4,
      '.docx': 0.22,
      '.xlsx': 0.1,
      '.png': 0.1,
      '.jpg': 0.06,
      '.pptx': 0.06,
      '.key': 0.02,
      '.txt': 0.02,
      '.zip': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-4',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-5',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-8',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-exclusive-2',
        type: 'extension',
        value: '.key',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-6',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-common-7',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-ignore-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.career-jobhunt-portfolio-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    enabledWorkspacePlugins: ['perception_nsfw']
  },
  {
    id: 'builtin.workflow.online-course-production',
    templateId: 'tpl_online_course_production',
    targetIdentityIds: ['id.edu.trainer', 'id.student.self_learner'],
    name: t('在线课程与网课制作'),
    summary: t('课程大纲、录课原片、课件讲义到剪辑交付的网课生产线'),
    version: '1.0.0',
    persona: t('制作与售卖在线课程的讲师与课程团队'),
    category: 'creative',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('学科领域')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-课程大纲与脚本'),
        children: [{ name: t('课程大纲') }, { name: t('逐字稿') }, { name: t('分镜脚本') }]
      },
      {
        name: t('02-录课原片'),
        children: [{ name: t('屏幕录制') }, { name: t('出镜原片') }, { name: t('备用素材') }]
      },
      {
        name: t('03-课件与讲义'),
        children: [{ name: t('PPT课件') }, { name: t('讲义PDF') }, { name: t('练习题') }]
      },
      {
        name: t('04-剪辑工程'),
        children: [{ name: t('剪辑工程文件') }, { name: t('字幕文件') }, { name: t('配音音轨') }]
      },
      {
        name: t('05-学员作业'),
        children: [{ name: t('作业提交') }, { name: t('批改记录') }, { name: t('优秀作业') }]
      },
      {
        name: t('06-交付与分发版本'),
        children: [{ name: t('成片渲染') }, { name: t('平台分发版') }, { name: t('宣传片') }]
      }
    ],
    extensionWeights: {
      '.mp4': 0.3,
      '.mov': 0.1,
      '.mkv': 0.04,
      '.pdf': 0.14,
      '.pptx': 0.14,
      '.docx': 0.08,
      '.png': 0.08,
      '.jpg': 0.04,
      '.srt': 0.03,
      '.wav': 0.02,
      '.mp3': 0.02,
      '.zip': 0.01
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.online-course-production-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-8',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-3',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-9',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-4',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-5',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-6',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-10',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-11',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-12',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-common-7',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.online-course-production-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-ignore-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.online-course-production-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'VIDEO_CREATOR',
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.livestream-creator-ops',
    templateId: 'tpl_livestream_creator_ops',
    targetIdentityIds: ['id.ops.newmedia', 'id.ops.private_domain', 'id.ops.ecommerce'],
    name: t('直播与主播运营'),
    summary: t('直播回放、高光切片、场控脚本到带货数据复盘的主播运营档案'),
    version: '1.0.0',
    persona: t('直播主播与直播运营团队'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 10l4.55-2.27A1 1 0 0 1 21 8.62v6.76a1 1 0 0 1-1.45.89L15 14"/><rect x="1" y="6" width="14" height="12" rx="2"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-直播回放'),
        children: [{ name: t('完整回放') }, { name: t('平台存档') }, { name: t('备用录制') }]
      },
      {
        name: t('02-高光切片'),
        children: [{ name: t('精彩瞬间') }, { name: t('名场面') }, { name: t('切片发布版') }]
      },
      {
        name: t('03-场控脚本'),
        children: [{ name: t('直播流程') }, { name: t('话术脚本') }, { name: t('互动环节') }]
      },
      {
        name: t('04-直播间物料'),
        children: [{ name: t('背景与贴片') }, { name: t('弹幕互动图') }, { name: t('商品卡') }]
      },
      {
        name: t('05-带货与打赏数据'),
        children: [{ name: t('销售数据') }, { name: t('打赏记录') }, { name: t('商品清单') }]
      },
      {
        name: t('06-复盘报告'),
        children: [{ name: t('流量复盘') }, { name: t('转化复盘') }, { name: t('改进计划') }]
      }
    ],
    extensionWeights: {
      '.mp4': 0.34,
      '.flv': 0.12,
      '.mov': 0.06,
      '.png': 0.12,
      '.jpg': 0.06,
      '.xlsx': 0.1,
      '.csv': 0.06,
      '.docx': 0.06,
      '.psd': 0.04,
      '.txt': 0.04
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.livestream-creator-ops-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-exclusive-1',
        type: 'extension',
        value: '.flv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-5',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-8',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-6',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-9',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-common-7',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.livestream-creator-ops-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-ignore-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.livestream-creator-ops-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'VIDEO_CREATOR',
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.foodblogger-recipe-studio',
    templateId: 'tpl_foodblogger_recipe_studio',
    targetIdentityIds: ['id.life.cooking_foodie', 'id.hobby.vlogger'],
    name: t('美食博主与食谱研发'),
    summary: t('菜品拍摄、配方研发、探店素材到图文成稿的美食创作档案'),
    version: '1.0.0',
    persona: t('美食博主与食谱研发创作者'),
    category: 'creative',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3zm0 0v7"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-菜品成品图'),
        children: [{ name: t('精修成品') }, { name: t('俯拍全家福') }, { name: t('细节特写') }]
      },
      {
        name: t('02-制作过程拍摄'),
        children: [{ name: t('步骤图') }, { name: t('过程视频') }, { name: t('失败记录') }]
      },
      {
        name: t('03-配方研发卡'),
        children: [{ name: t('配方卡') }, { name: t('用量比例') }, { name: t('改良版本') }]
      },
      {
        name: t('04-探店与素材'),
        children: [{ name: t('探店拍摄') }, { name: t('门店素材') }, { name: t('氛围参考') }]
      },
      {
        name: t('05-图文成稿'),
        children: [{ name: t('菜谱文案') }, { name: t('小红书图文') }, { name: t('公众号长文') }]
      },
      {
        name: t('06-平台分发与数据'),
        children: [{ name: t('发布版本') }, { name: t('数据复盘') }, { name: t('商单合作') }]
      }
    ],
    extensionWeights: {
      '.jpg': 0.32,
      '.jpeg': 0.12,
      '.png': 0.2,
      '.heic': 0.06,
      '.mp4': 0.1,
      '.mov': 0.05,
      '.docx': 0.05,
      '.pdf': 0.04,
      '.xlsx': 0.04,
      '.txt': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-5',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-6',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-7',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-8',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-9',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-common-10',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-ignore-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.foodblogger-recipe-studio-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.travelblogger-shoot-studio',
    templateId: 'tpl_travelblogger_shoot_studio',
    targetIdentityIds: ['id.hobby.photographer', 'id.hobby.vlogger', 'id.life.traveler'],
    name: t('旅行博主与旅拍工作室'),
    summary: t('行程机位、原片精修、视频航拍到图文商单的旅拍创作档案'),
    version: '1.0.0',
    persona: t('旅行博主与旅拍工作室团队'),
    category: 'creative',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('地理位置')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-行程与机位'),
        children: [{ name: t('行程规划') }, { name: t('机位地图') }, { name: t('攻略收藏') }]
      },
      {
        name: t('02-原片RAW与JPG'),
        children: [{ name: t('RAW原片') }, { name: t('JPG直出') }, { name: t('筛选入围') }]
      },
      {
        name: t('03-精修客片'),
        children: [{ name: t('调色精修') }, { name: t('客片交付') }, { name: t('组图排版') }]
      },
      {
        name: t('04-视频与航拍'),
        children: [{ name: t('旅拍视频') }, { name: t('航拍素材') }, { name: t('剪辑成片') }]
      },
      {
        name: t('05-图文成稿'),
        children: [{ name: t('游记长文') }, { name: t('种草短文') }, { name: t('九宫格') }]
      },
      {
        name: t('06-平台分发与商单'),
        children: [{ name: t('发布版本') }, { name: t('数据复盘') }, { name: t('品牌商单') }]
      }
    ],
    extensionWeights: {
      '.jpg': 0.2533,
      '.jpeg': 0.078,
      '.png': 0.117,
      '.heic': 0.0488,
      '.cr2': 0.0585,
      '.arw': 0.0488,
      '.nef': 0.039,
      '.dng': 0.039,
      '.mp4': 0.117,
      '.mov': 0.078,
      '.psd': 0.039,
      '.docx': 0.0293,
      '.xlsx': 0.0293,
      '.cr3': 0.005,
      '.raf': 0.005,
      '.rw2': 0.005,
      '.orf': 0.005,
      '.hdr': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-exclusive-1',
        type: 'extension',
        value: '.cr2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-exclusive-2',
        type: 'extension',
        value: '.arw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-exclusive-3',
        type: 'extension',
        value: '.nef',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-exclusive-4',
        type: 'extension',
        value: '.dng',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-5',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-6',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-exclusive-5',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-7',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-common-8',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ext-cr3',
        type: 'extension',
        value: '.cr3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ext-raf',
        type: 'extension',
        value: '.raf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ext-rw2',
        type: 'extension',
        value: '.rw2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ext-orf',
        type: 'extension',
        value: '.orf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ext-hdr',
        type: 'extension',
        value: '.hdr',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ignore-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.travelblogger-shoot-studio-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.study-tour-camp-organizer',
    templateId: 'tpl_study_tour_camp_organizer',
    targetIdentityIds: ['id.edu.k12_teacher', 'id.edu.trainer'],
    name: t('研学营地与亲子活动组织'),
    summary: t('行程方案、安全预案、家长通知到活动复盘的研学营地组织档案'),
    version: '1.0.0',
    persona: t('研学机构与营地活动组织者'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 2v3M14 2v3M9 5h6l1 3H8z"/><path d="M12 8v13M8 21h8"/><path d="M12 11l6-4M12 11l-6-4"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件用途')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-行程方案与课表'),
        children: [{ name: t('行程方案') }, { name: t('课程课表') }, { name: t('场地安排') }]
      },
      {
        name: t('02-安全与应急预案'),
        children: [{ name: t('安全预案') }, { name: t('医疗保障') }, { name: t('应急联系') }]
      },
      {
        name: t('03-家长通知与报名'),
        children: [{ name: t('报名表') }, { name: t('家长告知书') }, { name: t('缴费记录') }]
      },
      {
        name: t('04-活动现场照片视频'),
        children: [{ name: t('活动照片') }, { name: t('活动视频') }, { name: t('精彩瞬间') }]
      },
      {
        name: t('05-学员作品与证书'),
        children: [{ name: t('学员作品') }, { name: t('结业证书') }, { name: t('评优记录') }]
      },
      {
        name: t('06-结营与复盘'),
        children: [{ name: t('结营仪式') }, { name: t('复盘报告') }, { name: t('家长反馈') }]
      }
    ],
    extensionWeights: {
      '.pdf': 0.22,
      '.docx': 0.18,
      '.xlsx': 0.12,
      '.jpg': 0.18,
      '.jpeg': 0.06,
      '.png': 0.08,
      '.mp4': 0.08,
      '.mov': 0.04,
      '.pptx': 0.04
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-5',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-6',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-7',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-8',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-common-9',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.study-tour-camp-organizer-ignore-1',
        type: 'extension',
        value: '.exe',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-ignore-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.study-tour-camp-organizer-ignore-4',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.wedding-planning',
    templateId: 'tpl_wedding_planning',
    targetIdentityIds: ['id.life.homemaker'],
    name: t('婚礼策划全案档案'),
    summary: t(
      '备婚全周期6-12个月，婚纱照原片精修、场地供应商、预算合同、请柬视觉与当天跟拍素材一站归档'
    ),
    version: '1.0.0',
    persona: t('正在筹备婚礼的新人与婚礼策划师'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('处理状态')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-婚纱照原片与精修'),
        children: [{ name: t('原片RAW') }, { name: t('精修成片') }, { name: t('选片对比') }]
      },
      {
        name: t('02-场地与供应商'),
        children: [
          { name: t('场地对比') },
          { name: t('摄影摄像') },
          { name: t('司仪化妆') },
          { name: t('婚庆布置') }
        ]
      },
      {
        name: t('03-预算与合同'),
        children: [{ name: t('总预算表') }, { name: t('供应商合同') }, { name: t('付款节点') }]
      },
      {
        name: t('04-请柬与视觉物料'),
        children: [
          { name: t('请柬设计源文件') },
          { name: t('席位卡桌卡') },
          { name: t('迎宾海报') }
        ]
      },
      {
        name: t('05-当天素材与跟拍'),
        children: [{ name: t('跟拍视频') }, { name: t('仪式照片') }, { name: t('快剪成片') }]
      },
      {
        name: t('06-蜜月与收尾'),
        children: [{ name: t('蜜月行程') }, { name: t('婚礼结算') }, { name: t('致谢与回礼') }]
      }
    ],
    extensionWeights: {
      '.jpg': 0.1908,
      '.jpeg': 0.0382,
      '.png': 0.0764,
      '.heic': 0.0287,
      '.raw': 0.0191,
      '.cr2': 0.0191,
      '.nef': 0.0191,
      '.mp4': 0.1337,
      '.mov': 0.0287,
      '.psd': 0.0478,
      '.ai': 0.0382,
      '.indd': 0.0191,
      '.pdf': 0.1146,
      '.xlsx': 0.0955,
      '.docx': 0.0382,
      '.zip': 0.0287,
      '.rar': 0.0191,
      '.cr3': 0.005,
      '.arw': 0.005,
      '.dng': 0.005,
      '.raf': 0.005,
      '.rw2': 0.005,
      '.orf': 0.005,
      '.idml': 0.005,
      '.eps': 0.005,
      '.svg': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.wedding-planning-exclusive-1',
        type: 'extension',
        value: '.raw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-5',
        type: 'extension',
        value: '.cr2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-6',
        type: 'extension',
        value: '.nef',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-7',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-8',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-9',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-10',
        type: 'extension',
        value: '.ai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-11',
        type: 'extension',
        value: '.indd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-12',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-13',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-14',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-15',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-common-16',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-cr3',
        type: 'extension',
        value: '.cr3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-arw',
        type: 'extension',
        value: '.arw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-dng',
        type: 'extension',
        value: '.dng',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-raf',
        type: 'extension',
        value: '.raf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-rw2',
        type: 'extension',
        value: '.rw2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-orf',
        type: 'extension',
        value: '.orf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-idml',
        type: 'extension',
        value: '.idml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-eps',
        type: 'extension',
        value: '.eps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ext-svg',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.wedding-planning-ignore-1',
        type: 'extension',
        value: '.cr3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ignore-2',
        type: 'extension',
        value: '.arw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ignore-3',
        type: 'extension',
        value: '.srw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ignore-4',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wedding-planning-ignore-5',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.car-lifecycle',
    templateId: 'tpl_car_lifecycle',
    targetIdentityIds: ['id.life.household_assets', 'id.life.homemaker'],
    name: t('汽车全生命周期档案'),
    summary: t(
      '私家车购车到卖车5-10年，购车合同保险年检保养维修事故理赔改装记录一站留存，卖车最值钱的完整证据链'
    ),
    version: '1.0.0',
    persona: t('私家车主与家庭用车管理人'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 17h14M6 17l-1-5 2-5h10l2 5-1 5"/><circle cx="7.5" cy="17.5" r="1.5"/><circle cx="16.5" cy="17.5" r="1.5"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('合同票据细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-购车文件'),
        children: [
          { name: t('购车合同') },
          { name: t('发票与合格证') },
          { name: t('登记证书') },
          { name: t('购置税完税') }
        ]
      },
      {
        name: t('02-保险与年检'),
        children: [
          { name: t('交强险保单') },
          { name: t('商业险保单') },
          { name: t('年检记录') },
          { name: t('车船税') }
        ]
      },
      {
        name: t('03-保养维修'),
        children: [
          { name: t('保养手册') },
          { name: t('4S保养工单') },
          { name: t('第三方维修') },
          { name: t('易损件更换') }
        ]
      },
      {
        name: t('04-事故与理赔'),
        children: [
          { name: t('事故现场照片') },
          { name: t('交警责任认定') },
          { name: t('理赔材料') },
          { name: t('维修定损') }
        ]
      },
      {
        name: t('05-改装与加装'),
        children: [{ name: t('加装清单') }, { name: t('改装发票') }, { name: t('改装备案') }]
      }
    ],
    extensionWeights: {
      '.pdf': 0.32,
      '.jpg': 0.16,
      '.jpeg': 0.03,
      '.png': 0.07,
      '.heic': 0.02,
      '.docx': 0.1,
      '.xlsx': 0.12,
      '.mp4': 0.06,
      '.mov': 0.02,
      '.zip': 0.02,
      '.eml': 0.04,
      '.csv': 0.04
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.car-lifecycle-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-3',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-4',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-5',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-6',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-7',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-8',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-9',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-10',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-11',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-common-12',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.car-lifecycle-ignore-1',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-ignore-2',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-ignore-3',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-ignore-4',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.car-lifecycle-ignore-5',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.baby-growth-archive',
    templateId: 'tpl_baby_growth_archive',
    targetIdentityIds: ['id.life.k12_student_parent', 'id.life.homemaker'],
    name: t('宝宝成长与育儿档案'),
    summary: t(
      '0-6岁新手父母，成长照片视频、疫苗体检、医疗就诊、早教记录与成长纪念册归档，对应长辈端senior-life-archive的婴幼儿缺口'
    ),
    version: '1.0.0',
    persona: t('0-6岁婴幼儿父母与家庭照护人'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M5 21v-1a7 7 0 0 1 14 0v1"/><path d="M9 8h.01M15 8h.01"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('家庭生活细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-成长照片视频'),
        children: [{ name: t('满月百天周岁') }, { name: t('日常随手拍') }, { name: t('成长视频') }]
      },
      {
        name: t('02-疫苗与体检'),
        children: [{ name: t('疫苗本扫描') }, { name: t('儿保体检单') }, { name: t('生长曲线') }]
      },
      {
        name: t('03-医疗就诊'),
        children: [{ name: t('门诊病历') }, { name: t('用药记录') }, { name: t('检查报告') }]
      },
      {
        name: t('04-教育与早教'),
        children: [{ name: t('早教课程') }, { name: t('启蒙素材') }, { name: t('亲子活动') }]
      },
      {
        name: t('05-成长纪念册'),
        children: [{ name: t('纪念册排版') }, { name: t('成长语录') }, { name: t('亲子合影') }]
      }
    ],
    extensionWeights: {
      '.jpg': 0.3,
      '.jpeg': 0.05,
      '.png': 0.07,
      '.heic': 0.04,
      '.mp4': 0.16,
      '.mov': 0.05,
      '.pdf': 0.17,
      '.docx': 0.05,
      '.xlsx': 0.06,
      '.txt': 0.02,
      '.zip': 0.03
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.baby-growth-archive-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-5',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-6',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-8',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-9',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-10',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-common-11',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.baby-growth-archive-ignore-1',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-ignore-2',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-ignore-3',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-ignore-4',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.baby-growth-archive-ignore-5',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.personal-finance-invest',
    templateId: 'tpl_personal_finance_invest',
    targetIdentityIds: [
      'id.finance.accountant',
      'id.life.household_assets',
      'id.scene.finance_tax_docs'
    ],
    name: t('家庭理财与投资记账'),
    summary: t(
      '个人与家庭理财全链路，账户对账单、投资持仓、个税汇算、贷款负债与家庭预算表归档，与企业财务finance-contract形成个人线互补'
    ),
    version: '1.0.0',
    persona: t('有理财习惯的家庭与个人投资者'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="M7 15l4-5 4 3 5-7"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('财务类型')}}]{SMART_NAME}_{MOD:YYYY-MM-DD}`,
    preset_directory_tree: [
      {
        name: t('01-账户与对账单'),
        children: [{ name: t('银行对账单') }, { name: t('信用卡账单') }, { name: t('支付账户') }]
      },
      {
        name: t('02-投资持仓'),
        children: [
          { name: t('基金股票持仓截图') },
          { name: t('加密钱包') },
          { name: t('券商月报') }
        ]
      },
      {
        name: t('03-个税与汇算'),
        children: [{ name: t('年度汇算') }, { name: t('个税凭证') }, { name: t('专项扣除') }]
      },
      {
        name: t('04-贷款与负债'),
        children: [{ name: t('房贷还款表') }, { name: t('消费贷') }, { name: t('负债汇总') }]
      },
      {
        name: t('05-家庭预算'),
        children: [{ name: t('月度预算表') }, { name: t('年度预算') }, { name: t('记账凭证') }]
      }
    ],
    extensionWeights: {
      '.xlsx': 0.24,
      '.xls': 0.04,
      '.pdf': 0.26,
      '.csv': 0.12,
      '.docx': 0.06,
      '.png': 0.08,
      '.jpg': 0.04,
      '.jpeg': 0.01,
      '.txt': 0.02,
      '.zip': 0.02,
      '.eml': 0.05,
      '.qif': 0.02,
      '.ofx': 0.02,
      '.json': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.personal-finance-invest-exclusive-1',
        type: 'extension',
        value: '.qif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-exclusive-2',
        type: 'extension',
        value: '.ofx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-4',
        type: 'extension',
        value: '.xls',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-5',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-6',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-7',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-8',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-9',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-10',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-11',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-12',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-13',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-common-14',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.personal-finance-invest-ignore-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-ignore-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-ignore-3',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-ignore-4',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-ignore-5',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-ignore-6',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.personal-finance-invest-ignore-7',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.insurance-policy-vault',
    templateId: 'tpl_insurance_policy_vault',
    targetIdentityIds: ['id.life.household_assets', 'id.life.homemaker'],
    name: t('家庭保险保单中枢'),
    summary: t(
      '给全家配置保险的决策人，重疾医疗意外寿险车险家财险电子保单、条款责任、缴费续保与理赔材料一站管理，出险时秒调保单'
    ),
    version: '1.0.0',
    persona: t('家庭保险配置决策人与投保人'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('合同票据细分')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-保单电子件'),
        children: [
          { name: t('重疾险') },
          { name: t('医疗险') },
          { name: t('意外险') },
          { name: t('寿险') },
          { name: t('车险家财险') }
        ]
      },
      {
        name: t('02-条款与责任'),
        children: [{ name: t('保险条款') }, { name: t('责任免除') }, { name: t('现金价值表') }]
      },
      {
        name: t('03-缴费与续保'),
        children: [{ name: t('缴费记录') }, { name: t('续保提醒') }, { name: t('保全变更') }]
      },
      {
        name: t('04-理赔材料'),
        children: [{ name: t('理赔申请') }, { name: t('病历资料') }, { name: t('理赔进度') }]
      }
    ],
    extensionWeights: {
      '.pdf': 0.42,
      '.jpg': 0.12,
      '.jpeg': 0.04,
      '.png': 0.06,
      '.heic': 0.02,
      '.docx': 0.1,
      '.xlsx': 0.1,
      '.txt': 0.02,
      '.eml': 0.06,
      '.zip': 0.02,
      '.msg': 0.02,
      '.rtf': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.insurance-policy-vault-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-3',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-4',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-5',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-6',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-7',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-8',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-9',
        type: 'extension',
        value: '.eml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-10',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-11',
        type: 'extension',
        value: '.msg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-common-12',
        type: 'extension',
        value: '.rtf',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-3',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-4',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-5',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-6',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-7',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.insurance-policy-vault-ignore-8',
        type: 'extension',
        value: '.stl',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'SCAN_DOSSIER_OCR',
    enabledWorkspacePlugins: ['perception_nsfw']
  },
  {
    id: 'builtin.workflow.podcast-production',
    templateId: 'tpl_podcast_production',
    targetIdentityIds: [
      'id.hobby.vlogger',
      'id.creator.sound_designer',
      'id.scene.voice_recordings_audio'
    ],
    name: t('播客与音频节目制作'),
    summary: t(
      '播客主播有声书配音创作者，原始录音、多轨工程、逐字稿shownotes、封面视觉与分发成片归档，区别于音乐制作与影视收藏的创作向空缺'
    ),
    version: '1.0.0',
    persona: t('播客主播、有声书与配音创作者'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1"/><path d="M12 18v4"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('音乐类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-原始录音'),
        children: [{ name: t('单集原始音轨') }, { name: t('访谈素材') }, { name: t('环境音') }]
      },
      {
        name: t('02-剪辑工程'),
        children: [{ name: t('多轨工程文件') }, { name: t('混音导出') }, { name: t('降噪备份') }]
      },
      {
        name: t('03-音乐与音效'),
        children: [{ name: t('片头片尾曲') }, { name: t('转场音效') }, { name: t('BGM授权') }]
      },
      {
        name: t('04-逐字稿与shownotes'),
        children: [{ name: t('逐字稿') }, { name: t('时间轴字幕') }, { name: 'shownotes' }]
      },
      {
        name: t('05-封面视觉'),
        children: [{ name: t('单集封面') }, { name: t('节目主视觉') }, { name: t('宣发图') }]
      },
      {
        name: t('06-分发成片'),
        children: [{ name: t('各平台成片') }, { name: t('平台元数据') }, { name: t('发布记录') }]
      }
    ],
    extensionWeights: {
      '.wav': 0.11,
      '.mp3': 0.25,
      '.m4a': 0.05,
      '.aac': 0.02,
      '.ogg': 0.02,
      '.flac': 0.03,
      '.aup3': 0.06,
      '.sesx': 0.04,
      '.srt': 0.05,
      '.vtt': 0.02,
      '.txt': 0.04,
      '.docx': 0.03,
      '.mp4': 0.07,
      '.mov': 0.03,
      '.png': 0.06,
      '.jpg': 0.03,
      '.psd': 0.03,
      '.pdf': 0.04,
      '.zip': 0.02
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.podcast-production-exclusive-1',
        type: 'extension',
        value: '.aup3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-exclusive-2',
        type: 'extension',
        value: '.sesx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-3',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-4',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-5',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-6',
        type: 'extension',
        value: '.aac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-7',
        type: 'extension',
        value: '.ogg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-8',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-9',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-10',
        type: 'extension',
        value: '.vtt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-11',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-12',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-13',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-14',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-15',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-16',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-17',
        type: 'extension',
        value: '.psd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-18',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-common-19',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.podcast-production-ignore-1',
        type: 'extension',
        value: '.cbz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-ignore-2',
        type: 'extension',
        value: '.cbr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-ignore-3',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.podcast-production-ignore-4',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'AUDIO_VOICE_RECORD',
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.3dprint-maker',
    templateId: 'tpl_3dprint_maker',
    targetIdentityIds: ['id.dev.embedded', 'id.designer.3d', 'id.life.tech_geek'],
    name: t('3D打印与创客工坊'),
    summary: t(
      '3D打印爱好者与Arduino树莓派创客，模型文件、切片参数、失败复盘照片、开源电子项目与耗材清单归档，与工程开发及动画渲染边界清晰'
    ),
    version: '1.0.0',
    persona: t('3D打印爱好者与开源硬件创客'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2l8 4.5v9L12 20l-8-4.5v-9z"/><path d="M12 11l8-4.5M12 11v9M12 11L4 6.5"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-模型文件'),
        children: [{ name: t('STL模型') }, { name: t('3MF项目') }, { name: t('源文件') }]
      },
      {
        name: t('02-打印参数'),
        children: [{ name: t('切片配置') }, { name: t('耗材档案') }, { name: t('打印机配置') }]
      },
      {
        name: t('03-成品与复盘'),
        children: [{ name: t('成品照片') }, { name: t('失败件复盘') }, { name: t('打印记录') }]
      },
      {
        name: t('04-电子项目'),
        children: [{ name: t('Arduino固件') }, { name: t('树莓派脚本') }, { name: t('电路图') }]
      },
      {
        name: t('05-工具与耗材'),
        children: [{ name: t('工具清单') }, { name: t('耗材库存') }, { name: t('采购记录') }]
      }
    ],
    extensionWeights: {
      '.3mf': 0.1504,
      '.gcode': 0.1128,
      '.stl': 0.0564,
      '.obj': 0.0376,
      '.step': 0.0376,
      '.fcstd': 0.047,
      '.png': 0.1034,
      '.jpg': 0.0752,
      '.jpeg': 0.0188,
      '.mp4': 0.0564,
      '.ino': 0.0282,
      '.pdf': 0.0564,
      '.xlsx': 0.0564,
      '.txt': 0.0282,
      '.json': 0.0282,
      '.zip': 0.047,
      '.igs': 0.005,
      '.iges': 0.005,
      '.stp': 0.005,
      '.ply': 0.005,
      '.glb': 0.005,
      '.gltf': 0.005,
      '.fbx': 0.005,
      '.dae': 0.005,
      '.blend': 0.005,
      '.blend1': 0.005,
      '.dxf': 0.005,
      '.dwg': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.3dprint-maker-exclusive-1',
        type: 'extension',
        value: '.3mf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-exclusive-2',
        type: 'extension',
        value: '.gcode',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-exclusive-3',
        type: 'extension',
        value: '.fcstd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-4',
        type: 'extension',
        value: '.stl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-5',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-6',
        type: 'extension',
        value: '.step',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-7',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-8',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-9',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-10',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-11',
        type: 'extension',
        value: '.ino',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-12',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-13',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-14',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-15',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-common-16',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-igs',
        type: 'extension',
        value: '.igs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-iges',
        type: 'extension',
        value: '.iges',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-stp',
        type: 'extension',
        value: '.stp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-ply',
        type: 'extension',
        value: '.ply',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-glb',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-gltf',
        type: 'extension',
        value: '.gltf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-fbx',
        type: 'extension',
        value: '.fbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-dae',
        type: 'extension',
        value: '.dae',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-blend',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-blend1',
        type: 'extension',
        value: '.blend1',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-dxf',
        type: 'extension',
        value: '.dxf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ext-dwg',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.3dprint-maker-ignore-1',
        type: 'extension',
        value: '.cbz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ignore-2',
        type: 'extension',
        value: '.cbr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ignore-3',
        type: 'extension',
        value: '.flp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.3dprint-maker-ignore-4',
        type: 'extension',
        value: '.als',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'CODE_DEVOPS',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.collectible-model-archive',
    templateId: 'tpl_collectible_model_archive',
    targetIdentityIds: ['id.media.collector_hoarder', 'id.life.digital_hoarder'],
    name: t('模型手办与收藏品档案'),
    summary: t(
      '高达乐高兵人雕像球鞋潮玩收藏者，素组进度照、涂装成品、盒照、购买凭证与藏品清单估值归档，区别于玩家资料的实体收藏线'
    ),
    version: '1.0.0',
    persona: t('模型手办与潮玩收藏爱好者'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="M3.27 6.96L12 12.01l8.73-5.05M12 22.08V12"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('内容标签')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-藏品清单'),
        children: [{ name: t('藏品总表') }, { name: t('估值记录') }, { name: t('系列图鉴') }]
      },
      {
        name: t('02-制作过程'),
        children: [{ name: t('素组进度') }, { name: t('涂装过程') }, { name: t('改造记录') }]
      },
      {
        name: t('03-成品展示'),
        children: [{ name: t('成品照') }, { name: t('场景照') }, { name: t('对比照') }]
      },
      {
        name: t('04-购买凭证'),
        children: [{ name: t('购买发票') }, { name: t('盒照') }, { name: t('配件清单') }]
      },
      {
        name: t('05-交换出售'),
        children: [{ name: t('出售记录') }, { name: t('交换记录') }, { name: t('市场行情') }]
      }
    ],
    extensionWeights: {
      '.jpg': 0.228,
      '.jpeg': 0.057,
      '.png': 0.114,
      '.heic': 0.0285,
      '.webp': 0.019,
      '.pdf': 0.133,
      '.xlsx': 0.095,
      '.docx': 0.038,
      '.csv': 0.0475,
      '.mp4': 0.057,
      '.mov': 0.019,
      '.txt': 0.019,
      '.zip': 0.0475,
      '.rar': 0.0475,
      '.stl': 0.005,
      '.3mf': 0.005,
      '.obj': 0.005,
      '.fbx': 0.005,
      '.glb': 0.005,
      '.gltf': 0.005,
      '.ply': 0.005,
      '.step': 0.005,
      '.stp': 0.005,
      '.blend': 0.005
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.collectible-model-archive-common-1',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-2',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-4',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-5',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-7',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-8',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-9',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-10',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-11',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-12',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-13',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-common-14',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-stl',
        type: 'extension',
        value: '.stl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-3mf',
        type: 'extension',
        value: '.3mf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-obj',
        type: 'extension',
        value: '.obj',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-fbx',
        type: 'extension',
        value: '.fbx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-glb',
        type: 'extension',
        value: '.glb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-gltf',
        type: 'extension',
        value: '.gltf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-ply',
        type: 'extension',
        value: '.ply',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-step',
        type: 'extension',
        value: '.step',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-stp',
        type: 'extension',
        value: '.stp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ext-blend',
        type: 'extension',
        value: '.blend',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.collectible-model-archive-ignore-1',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ignore-2',
        type: 'extension',
        value: '.flac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.collectible-model-archive-ignore-3',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.ai-generated-content',
    templateId: 'tpl_ai_generated_content',
    targetIdentityIds: ['id.designer.graphic', 'id.hobby.vlogger', 'id.dev.ai_ml'],
    name: t('AI生成内容与提示词库'),
    summary: t(
      '重度AI用户MJ与SD出图、AI视频、GPT对话产物，生成图视频、提示词参数、模型版本工作流配置与精选作品集归档，当下增长最快的新型资产'
    ),
    version: '1.0.0',
    persona: t('重度AI生成内容创作者与提示词工程师'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-生成图像'),
        children: [{ name: t('文生图') }, { name: t('图生图') }, { name: t('局部重绘') }]
      },
      {
        name: t('02-生成视频'),
        children: [{ name: t('AI视频成片') }, { name: t('图生视频') }, { name: t('视频工作流') }]
      },
      {
        name: t('03-提示词与参数'),
        children: [{ name: t('正向提示词') }, { name: t('反向提示词') }, { name: t('种子参数') }]
      },
      {
        name: t('04-模型与工作流'),
        children: [{ name: t('大模型权重') }, { name: 'LoRA' }, { name: t('工作流配置') }]
      },
      {
        name: t('05-精选作品集'),
        children: [{ name: t('精选图集') }, { name: t('作品标注') }, { name: t('复现参数') }]
      }
    ],
    extensionWeights: {
      '.png': 0.2,
      '.jpg': 0.08,
      '.jpeg': 0.02,
      '.webp': 0.02,
      '.mp4': 0.12,
      '.mov': 0.03,
      '.webm': 0.02,
      '.gif': 0.02,
      '.safetensors': 0.06,
      '.ckpt': 0.04,
      '.gguf': 0.03,
      '.sai': 0.03,
      '.txt': 0.1,
      '.json': 0.07,
      '.csv': 0.03,
      '.yaml': 0.02,
      '.pdf': 0.04,
      '.docx': 0.02,
      '.zip': 0.05
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.ai-generated-content-exclusive-1',
        type: 'extension',
        value: '.safetensors',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-exclusive-2',
        type: 'extension',
        value: '.ckpt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-exclusive-3',
        type: 'extension',
        value: '.gguf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-4',
        type: 'extension',
        value: '.sai',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-5',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-6',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-7',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-8',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-9',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-10',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-11',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-12',
        type: 'extension',
        value: '.gif',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-13',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-14',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-15',
        type: 'extension',
        value: '.csv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-16',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-17',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-18',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-common-19',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.ai-generated-content-ignore-1',
        type: 'extension',
        value: '.cbz',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-ignore-2',
        type: 'extension',
        value: '.cbr',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-ignore-3',
        type: 'extension',
        value: '.dwg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.ai-generated-content-ignore-4',
        type: 'extension',
        value: '.flp',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    enabledWorkspacePlugins: ['perception_nsfw', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.capcut-short-video',
    templateId: 'tpl_capcut_short_video',
    templateType: 'workflow',
    targetIdentityIds: ['id.hobby.vlogger', 'id.scene.video_production_clips'],
    name: t('剪映 / CapCut 短视频素材与草稿库'),
    summary: t(
      '专为剪映与 CapCut 草稿目录打造，自动屏蔽工程碎片、抠图与波形缓存，聚焦视频成片、口播配音、封面贴图与字幕素材检索'
    ),
    version: '1.0.0',
    persona: t('短视频剪辑与剪映创作者'),
    category: 'creative',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 9l5 3-5 3V9z"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('画质等级')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-成片与导出视频'),
        children: [{ name: t('成片导出') }, { name: t('口播与剪辑片段') }]
      },
      {
        name: t('02-配音与背景音乐'),
        children: [{ name: t('口播配音') }, { name: t('BGM与音效') }]
      },
      {
        name: t('03-封面与字幕素材'),
        children: [{ name: t('封面与贴图') }, { name: t('字幕文件') }]
      }
    ],
    extensionWeights: {
      '.mp4': 0.34,
      '.mov': 0.14,
      '.mkv': 0.06,
      '.mp3': 0.1,
      '.wav': 0.08,
      '.aac': 0.04,
      '.m4a': 0.04,
      '.jpg': 0.06,
      '.png': 0.06,
      '.webp': 0.02,
      '.srt': 0.04,
      '.ass': 0.02
    },
    matchMarkers: {
      anyOf: ['jianyingpro drafts', 'capcut drafts'],
      combo: [
        'draft_content.json',
        'draft_meta_info.json',
        'draft_info.json',
        'draft_virtual_store.json'
      ],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.capcut-short-video-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-3',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-4',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-5',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-6',
        type: 'extension',
        value: '.aac',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-7',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-8',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-9',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-10',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-11',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-common-12',
        type: 'extension',
        value: '.ass',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-1',
        type: 'directory',
        value: 'audioAlg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-2',
        type: 'directory',
        value: 'videoAlg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-3',
        type: 'directory',
        value: 'matting',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-4',
        type: 'directory',
        value: 'smart_crop',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-5',
        type: 'directory',
        value: 'subdraft',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-6',
        type: 'directory',
        value: 'adjust_mask',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-7',
        type: 'directory',
        value: 'common_attachment',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-dir-8',
        type: 'directory',
        value: 'Timelines',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-wc-1',
        type: 'wildcard',
        value: 'draft_*.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-file-1',
        type: 'file',
        value: 'key_value.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.capcut-short-video-ignore-ext-1',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'VIDEO_CREATOR',
    aiOverrides: {
      videoAnalyzeDurationSec: 300,
      videoAsrDurationSec: 180
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.wechat-files',
    templateId: 'tpl_wechat_files',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.chat_software_files', 'id.office.general_clerk'],
    name: t('微信 / 企业微信接收文件库'),
    summary: t(
      '专为微信与企业微信本地文件目录打造，自动屏蔽加密图片缓存、消息库与小程序碎片，聚焦合同文档、表格、可读图片与视频归档'
    ),
    version: '1.0.0',
    persona: t('高频微信与企业微信办公用户'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-接收办公文档'),
        children: [{ name: t('合同与PDF') }, { name: t('表格与演示稿') }]
      },
      {
        name: t('02-图片与视频素材'),
        children: [{ name: t('可读图片与截图') }, { name: t('接收视频与语音') }]
      },
      {
        name: t('03-压缩包与资料归档'),
        children: [{ name: t('压缩资料包') }]
      }
    ],
    extensionWeights: {
      '.pdf': 0.18,
      '.docx': 0.14,
      '.xlsx': 0.12,
      '.pptx': 0.08,
      '.jpg': 0.14,
      '.png': 0.12,
      '.mp4': 0.1,
      '.mp3': 0.04,
      '.zip': 0.08
    },
    matchMarkers: {
      anyOf: ['wechat files', 'xwechat_files', 'wxwork'],
      combo: ['filestorage', 'msg', 'msgattach', 'accinfo.dat'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.wechat-files-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-4',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-5',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-6',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-7',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-8',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-common-9',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-1',
        type: 'directory',
        value: 'Msg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-2',
        type: 'directory',
        value: 'MsgAttach',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-3',
        type: 'directory',
        value: 'Thumb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-4',
        type: 'directory',
        value: 'Cache',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-5',
        type: 'directory',
        value: 'Applet',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-6',
        type: 'directory',
        value: 'Backup',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-7',
        type: 'directory',
        value: 'CustomEmotion',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-8',
        type: 'directory',
        value: 'Fav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-9',
        type: 'directory',
        value: 'Sns',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-10',
        type: 'directory',
        value: 'Temp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-dir-11',
        type: 'directory',
        value: 'Log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-ext-1',
        type: 'extension',
        value: '.dat',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-ext-2',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-ext-3',
        type: 'extension',
        value: '.wal',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-ext-4',
        type: 'extension',
        value: '.shm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-ext-5',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.wechat-files-ignore-ext-6',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    aiOverrides: {
      enableImageOcr: true
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.telegram-desktop',
    templateId: 'tpl_telegram_desktop',
    templateType: 'classification',
    targetIdentityIds: ['id.media.collector_hoarder', 'id.scene.chat_software_files'],
    name: t('Telegram Desktop 媒体与下载库'),
    summary: t(
      '专为 Telegram Desktop 媒体下载目录打造，自动屏蔽 tdata 会话、贴纸与未完成分片，聚焦视频、图片、电子书与资料包检索'
    ),
    version: '1.0.0',
    persona: t('Telegram 频道资料与媒体收藏者'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-频道视频与音频'),
        children: [{ name: t('下载视频') }, { name: t('音频与播客') }]
      },
      {
        name: t('02-图片与壁纸'),
        children: [{ name: t('频道图片') }]
      },
      {
        name: t('03-文档与压缩资料'),
        children: [{ name: t('PDF与电子书') }, { name: t('压缩资源包') }]
      }
    ],
    extensionWeights: {
      '.mp4': 0.22,
      '.mov': 0.06,
      '.mkv': 0.06,
      '.jpg': 0.14,
      '.png': 0.1,
      '.webp': 0.06,
      '.pdf': 0.08,
      '.epub': 0.04,
      '.docx': 0.04,
      '.xlsx': 0.04,
      '.zip': 0.06,
      '.rar': 0.02,
      '.7z': 0.02,
      '.mp3': 0.04,
      '.m4a': 0.02
    },
    matchMarkers: {
      anyOf: ['telegram desktop', 'tdata']
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.telegram-desktop-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-3',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-5',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-6',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-8',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-9',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-10',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-11',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-12',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-13',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-14',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-common-15',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.telegram-desktop-ignore-dir-1',
        type: 'directory',
        value: 'tdata',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-dir-2',
        type: 'directory',
        value: 'temp_data',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-dir-3',
        type: 'directory',
        value: 'dumps',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-dir-4',
        type: 'directory',
        value: 'emoji',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-dir-5',
        type: 'directory',
        value: 'stickers',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-ext-1',
        type: 'extension',
        value: '.tgs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-ext-2',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-ext-3',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.telegram-desktop-ignore-ext-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.im-office-recv',
    templateId: 'tpl_im_office_recv',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.chat_software_files', 'id.office.general_clerk'],
    name: t('QQ / 钉钉 / 飞书办公接收文件库'),
    summary: t(
      '专为 QQ FileRecv、钉钉与飞书办公接收目录打造，自动屏蔽客户端缓存与群聊表情碎片，聚焦办公文档、表格、截图与项目资料包'
    ),
    version: '1.0.0',
    persona: t('企业协同办公与多 IM 接收用户'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4h16v12H5.17L4 17.17V4z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-项目文档与报表'),
        children: [{ name: t('办公文档与PDF') }, { name: t('数据表格与PPT') }]
      },
      {
        name: t('02-群聊截图与录屏'),
        children: [{ name: t('沟通截图') }, { name: t('演示视频') }]
      },
      {
        name: t('03-项目交付压缩包'),
        children: [{ name: t('群传资料包') }]
      }
    ],
    extensionWeights: {
      '.pdf': 0.2,
      '.docx': 0.18,
      '.xlsx': 0.16,
      '.pptx': 0.12,
      '.jpg': 0.1,
      '.png': 0.1,
      '.mp4': 0.06,
      '.zip': 0.05,
      '.rar': 0.03
    },
    matchMarkers: {
      anyOf: ['tencent files', 'filerecv', 'nt_qq', 'dingtalkfiles'],
      combo: ['feishu', 'lark', 'dingtalk', 'received files', 'file_recv'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.im-office-recv-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-2',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-3',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-4',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-5',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-6',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-7',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-8',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-common-9',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.im-office-recv-ignore-dir-1',
        type: 'directory',
        value: 'nt_data',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-dir-2',
        type: 'directory',
        value: 'Group2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-dir-3',
        type: 'directory',
        value: 'Thumb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-dir-4',
        type: 'directory',
        value: 'Emoji',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-dir-5',
        type: 'directory',
        value: 'Cache',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-dir-6',
        type: 'directory',
        value: 'Log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-dir-7',
        type: 'directory',
        value: 'Temp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-ext-1',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-ext-2',
        type: 'extension',
        value: '.qdb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-ext-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.im-office-recv-ignore-ext-4',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC',
    aiOverrides: {
      enableImageOcr: true
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx', 'archive_vfs_parser']
  },
  {
    id: 'builtin.workflow.comfyui-sd-aigc',
    templateId: 'tpl_comfyui_sd_aigc',
    templateType: 'workflow',
    targetIdentityIds: ['id.designer.illustrator', 'id.dev.ai_ml'],
    name: t('ComfyUI / Stable Diffusion AI 绘图产物库'),
    summary: t(
      '专为 ComfyUI 与 Stable Diffusion 绘图输出目录打造，自动屏蔽大模型权重、LoRA 与插件目录，聚焦文生图成图、图生图重绘与工作流 JSON 归档'
    ),
    version: '1.0.0',
    persona: t('AI 绘图创作者与 AIGC 算法工程师'),
    category: 'creative',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-文生图与成图'),
        children: [{ name: t('精选高质量成图') }, { name: t('网格预览与批次图') }]
      },
      {
        name: t('02-图生图与重绘'),
        children: [{ name: t('高清修复与放大') }, { name: t('局部重绘与ControlNet') }]
      },
      {
        name: t('03-工作流与提示词'),
        children: [{ name: t('ComfyUI工作流JSON') }, { name: t('提示词与参数记录') }]
      }
    ],
    extensionWeights: {
      '.png': 0.4,
      '.webp': 0.2,
      '.jpg': 0.16,
      '.jpeg': 0.06,
      '.json': 0.12,
      '.txt': 0.06
    },
    matchMarkers: {
      anyOf: [
        'comfyui',
        'txt2img-images',
        'img2img-images',
        'txt2img-grids',
        'stable-diffusion-webui'
      ],
      combo: ['custom_nodes', 'checkpoints', 'loras', 'controlnet', 'workflows'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.comfyui-sd-aigc-common-1',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-common-2',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-common-3',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-common-4',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-common-5',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-common-6',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-1',
        type: 'directory',
        value: 'models',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-2',
        type: 'directory',
        value: 'checkpoints',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-3',
        type: 'directory',
        value: 'loras',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-4',
        type: 'directory',
        value: 'vae',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-5',
        type: 'directory',
        value: 'controlnet',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-6',
        type: 'directory',
        value: 'embeddings',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-7',
        type: 'directory',
        value: 'custom_nodes',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-8',
        type: 'directory',
        value: 'venv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-dir-9',
        type: 'directory',
        value: 'temp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-ext-1',
        type: 'extension',
        value: '.safetensors',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-ext-2',
        type: 'extension',
        value: '.ckpt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-ext-3',
        type: 'extension',
        value: '.pt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-ext-4',
        type: 'extension',
        value: '.pth',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-ext-5',
        type: 'extension',
        value: '.bin',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-ext-6',
        type: 'extension',
        value: '.onnx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.comfyui-sd-aigc-ignore-ext-7',
        type: 'extension',
        value: '.yaml',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY'
  },
  {
    id: 'builtin.workflow.obsidian-logseq-vault',
    templateId: 'tpl_obsidian_logseq_vault',
    templateType: 'classification',
    targetIdentityIds: ['id.life.digital_hoarder', 'id.student.self_learner'],
    name: t('Obsidian / Logseq 双链知识库'),
    summary: t(
      '专为 Obsidian 与 Logseq 本地 Markdown 双链知识库打造，自动屏蔽插件配置与历史备份碎片，聚焦笔记正文、日记、PDF 批注与插图附件管理'
    ),
    version: '1.0.0',
    persona: t('个人知识管理与双链笔记深度用户'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-双链笔记与日记'),
        children: [{ name: t('常青卡片笔记') }, { name: t('每日日志与复盘') }]
      },
      {
        name: t('02-附件与插图素材'),
        children: [{ name: t('笔记插图与截图') }, { name: t('参考PDF与文档') }]
      },
      {
        name: t('03-模板与归档'),
        children: [{ name: t('笔记模板库') }, { name: t('历史项目归档') }]
      }
    ],
    extensionWeights: {
      '.md': 0.4923,
      '.pdf': 0.1478,
      '.png': 0.1478,
      '.jpg': 0.0788,
      '.webp': 0.0493,
      '.txt': 0.0394,
      '.svg': 0.0296,
      '.excalidraw': 0.005,
      '.drawio': 0.005,
      '.xmind': 0.005
    },
    matchMarkers: {
      anyOf: ['.obsidian', 'logseq'],
      combo: ['journals', 'pages', 'whiteboards', 'logseq.edn'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.obsidian-logseq-vault-common-1',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-common-2',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-common-3',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-common-5',
        type: 'extension',
        value: '.webp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-common-6',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-common-7',
        type: 'extension',
        value: '.svg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ext-excalidraw',
        type: 'extension',
        value: '.excalidraw',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ext-drawio',
        type: 'extension',
        value: '.drawio',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ext-xmind',
        type: 'extension',
        value: '.xmind',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ignore-dir-1',
        type: 'directory',
        value: '.obsidian',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ignore-dir-2',
        type: 'directory',
        value: 'bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ignore-dir-3',
        type: 'directory',
        value: 'logseq',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ignore-ext-1',
        type: 'extension',
        value: '.canvas',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ignore-ext-2',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.obsidian-logseq-vault-ignore-ext-3',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC'
  },
  {
    id: 'builtin.workflow.zotero-endnote-library',
    templateId: 'tpl_zotero_endnote_library',
    templateType: 'classification',
    targetIdentityIds: ['id.researcher.faculty', 'id.student.grad'],
    name: t('Zotero / EndNote 学术文献库'),
    summary: t(
      '专为 Zotero 与 EndNote 本地文献库目录打造，自动屏蔽 SQLite 数据库、样式脚本与翻译器缓存，聚焦学术论文 PDF、电子书与文献阅读笔记'
    ),
    version: '1.0.0',
    persona: t('高校科研人员与硕博研究生'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-核心论文与期刊'),
        children: [{ name: t('精读期刊论文') }, { name: t('会议论文与预印本') }]
      },
      {
        name: t('02-学位论文与专著'),
        children: [{ name: t('硕博学位论文') }, { name: t('学术专著与教材') }]
      },
      {
        name: t('03-笔记与引用资料'),
        children: [{ name: t('文献阅读笔记') }, { name: t('引文与数据集附件') }]
      }
    ],
    extensionWeights: {
      '.pdf': 0.55,
      '.epub': 0.1,
      '.docx': 0.1,
      '.md': 0.08,
      '.bib': 0.07,
      '.ris': 0.05,
      '.txt': 0.05
    },
    matchMarkers: {
      anyOf: ['zotero.sqlite', 'zotero.sqlite.bak', 'endnote libraries'],
      combo: ['storage', 'styles', 'translators', 'better-bibtex.sqlite'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.zotero-endnote-library-common-1',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-common-2',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-common-3',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-common-4',
        type: 'extension',
        value: '.md',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-common-5',
        type: 'extension',
        value: '.bib',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-common-6',
        type: 'extension',
        value: '.ris',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-common-7',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-dir-1',
        type: 'directory',
        value: 'styles',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-dir-2',
        type: 'directory',
        value: 'translators',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-dir-3',
        type: 'directory',
        value: 'locate',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-dir-4',
        type: 'directory',
        value: 'pipes',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-dir-5',
        type: 'directory',
        value: 'tmp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-dir-6',
        type: 'directory',
        value: 'rdb',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-ext-1',
        type: 'extension',
        value: '.sqlite',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-ext-2',
        type: 'extension',
        value: '.sqlite-journal',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-ext-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-ext-4',
        type: 'extension',
        value: '.enl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-ext-5',
        type: 'extension',
        value: '.rdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-ext-6',
        type: 'extension',
        value: '.csl',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.zotero-endnote-library-ignore-ext-7',
        type: 'extension',
        value: '.prop',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'OFFICE_RESEARCH_DOC'
  },
  {
    id: 'builtin.workflow.meeting-recordings-hub',
    templateId: 'tpl_meeting_recordings_hub',
    templateType: 'workflow',
    targetIdentityIds: ['id.pm.product', 'id.office.general_clerk'],
    name: t('腾讯会议 / Zoom / 飞书会议录制库'),
    summary: t(
      '专为腾讯会议、Zoom 与飞书会议本地录制目录打造，自动屏蔽流媒体切片与客户端缓存，聚焦完整录屏、纯音频语音纪要与会议聊天文档'
    ),
    version: '1.0.0',
    persona: t('产品经理、项目负责人与高频会议办公人群'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-完整会议录屏'),
        children: [{ name: t('项目评审与例会录屏') }, { name: t('客户沟通与培训录像') }]
      },
      {
        name: t('02-纯音频与语音纪要'),
        children: [{ name: t('会议原始录音') }, { name: t('转写文本与纪要') }]
      },
      {
        name: t('03-聊天记录与演示稿'),
        children: [{ name: t('会议聊天记录') }, { name: t('会议PPT与参考文档') }]
      }
    ],
    extensionWeights: {
      '.mp4': 0.36,
      '.m4a': 0.24,
      '.mp3': 0.1,
      '.wav': 0.06,
      '.txt': 0.08,
      '.vtt': 0.06,
      '.pdf': 0.05,
      '.pptx': 0.05
    },
    matchMarkers: {
      anyOf: ['wemeet', 'tencent meeting', 'zoom recordings', 'feishu_meetings'],
      combo: [
        'zoom_0.mp4',
        'audio_only.m4a',
        'chat.txt',
        'playback.m3u8',
        'meeting_saved_chat.txt'
      ],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-2',
        type: 'extension',
        value: '.m4a',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-3',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-4',
        type: 'extension',
        value: '.wav',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-5',
        type: 'extension',
        value: '.txt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-6',
        type: 'extension',
        value: '.vtt',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-7',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-common-8',
        type: 'extension',
        value: '.pptx',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-dir-1',
        type: 'directory',
        value: 'cache',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-dir-2',
        type: 'directory',
        value: 'logs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-dir-3',
        type: 'directory',
        value: 'temp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-dir-4',
        type: 'directory',
        value: 'avatars',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-ext-1',
        type: 'extension',
        value: '.zoom',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-ext-2',
        type: 'extension',
        value: '.m3u8',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-ext-3',
        type: 'extension',
        value: '.ts',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-ext-4',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-ext-5',
        type: 'extension',
        value: '.idx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.meeting-recordings-hub-ignore-ext-6',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'AUDIO_VOICE_RECORD',
    aiOverrides: {
      videoAnalyzeDurationSec: 600,
      videoAsrDurationSec: 600
    },
    enabledWorkspacePlugins: ['asr_sensevoice_onnx']
  },
  {
    id: 'builtin.workflow.action-cam-drone-footage',
    templateId: 'tpl_action_cam_drone_footage',
    templateType: 'workflow',
    targetIdentityIds: ['id.hobby.vlogger', 'id.life.traveler'],
    name: t('DJI / GoPro / Insta360 航拍与运动相机素材库'),
    summary: t(
      '专为大疆航拍、GoPro 与 Insta360 运动相机存储卡及导出目录打造，自动屏蔽低清代理视频、缩略图与飞控日志，聚焦高清主视频与全景照片整理'
    ),
    version: '1.0.0',
    persona: t('航拍摄影师、运动相机玩家与旅行 Vlogger'),
    category: 'creative',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="5" cy="5" r="2.5"/><circle cx="19" cy="5" r="2.5"/><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="M7 7l3 3M17 7l-3 3M7 17l3-3M17 17l-3-3"/><rect x="9" y="9" width="6" height="6" rx="1"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-航拍与运动主素材'),
        children: [{ name: t('高清主视频素材') }, { name: t('延时与慢动作片段') }]
      },
      {
        name: t('02-全景与广角照片'),
        children: [{ name: t('航拍与全景照片') }, { name: t('RAW与DNG原片') }]
      },
      {
        name: t('03-精选剪辑候选'),
        children: [{ name: t('高光镜头精选') }, { name: t('成片导出与分享') }]
      }
    ],
    extensionWeights: {
      '.mp4': 0.36,
      '.mov': 0.16,
      '.insv': 0.12,
      '.jpg': 0.14,
      '.dng': 0.1,
      '.insp': 0.06,
      '.srt': 0.06
    },
    matchMarkers: {
      anyOf: ['100media', '100gopro', '101gopro', 'camera01', 'dji_album'],
      combo: ['dcim', 'panorama', 'hyperlapse', 'timelapse'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.action-cam-drone-footage-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-common-2',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-common-3',
        type: 'extension',
        value: '.insv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-common-4',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-common-5',
        type: 'extension',
        value: '.dng',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-common-6',
        type: 'extension',
        value: '.insp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-common-7',
        type: 'extension',
        value: '.srt',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-dir-1',
        type: 'directory',
        value: 'MISC',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-dir-2',
        type: 'directory',
        value: 'THM',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-dir-3',
        type: 'directory',
        value: 'LRC',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-dir-4',
        type: 'directory',
        value: 'LOG',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-ext-1',
        type: 'extension',
        value: '.lrf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-ext-2',
        type: 'extension',
        value: '.lrv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-ext-3',
        type: 'extension',
        value: '.thm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-ext-4',
        type: 'extension',
        value: '.bin',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-ext-5',
        type: 'extension',
        value: '.dat',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.action-cam-drone-footage-ignore-ext-6',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'VIDEO_CREATOR'
  },
  {
    id: 'builtin.workflow.iphone-dcim-import',
    templateId: 'tpl_iphone_dcim_import',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.personal_photos_album', 'id.scene.cross_device_transfer'],
    name: t('iPhone / iOS DCIM 相册导出库'),
    summary: t(
      '专为 iPhone 与 iPad 导出的 DCIM / Apple 相册目录打造，自动屏蔽 .AAE 调色附属与缩略图缓存，聚焦实况照片、HEIC 原图、手机视频与截屏归档'
    ),
    version: '1.0.0',
    persona: t('iPhone / iPad 手机相册备份与跨设备导出用户'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="2" width="12" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/><circle cx="12" cy="9" r="2.5"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-实况与日常照片'),
        children: [{ name: t('HEIC与JPG照片') }, { name: t('人像与旅行精选') }]
      },
      {
        name: t('02-手机拍摄视频'),
        children: [{ name: t('日常录影与Vlog') }, { name: t('慢动作与延时视频') }]
      },
      {
        name: t('03-截屏与保存图'),
        children: [{ name: t('手机截屏与备忘') }, { name: t('社交保存图片') }]
      }
    ],
    extensionWeights: {
      '.heic': 0.3,
      '.jpg': 0.24,
      '.jpeg': 0.06,
      '.mov': 0.18,
      '.mp4': 0.08,
      '.png': 0.1,
      '.dng': 0.04
    },
    matchMarkers: {
      anyOf: ['100apple', '101apple', '102apple'],
      combo: ['dcim', 'apple_photo_import', '100cloud'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.iphone-dcim-import-common-1',
        type: 'extension',
        value: '.heic',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-common-2',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-common-3',
        type: 'extension',
        value: '.jpeg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-common-4',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-common-5',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-common-6',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-common-7',
        type: 'extension',
        value: '.dng',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.iphone-dcim-import-ignore-dir-1',
        type: 'directory',
        value: '.MISC',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-ignore-dir-2',
        type: 'directory',
        value: 'Thumbnails',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-ignore-ext-1',
        type: 'extension',
        value: '.aae',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-ignore-ext-2',
        type: 'extension',
        value: '.plist',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-ignore-ext-3',
        type: 'extension',
        value: '.thm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.iphone-dcim-import-ignore-ext-4',
        type: 'extension',
        value: '.db',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'PHOTO_GALLERY',
    aiOverrides: {
      enableImageOcr: true
    },
    enabledWorkspacePlugins: ['perception_nsfw', 'face_recognition_tool', 'object_detection_pro']
  },
  {
    id: 'builtin.workflow.cloud-drive-downloads',
    templateId: 'tpl_cloud_drive_downloads',
    templateType: 'classification',
    targetIdentityIds: ['id.scene.downloads_triage', 'id.life.digital_hoarder'],
    name: t('网盘与下载器混合文件库'),
    summary: t(
      '专为百度网盘、夸克、阿里云盘、115 与迅雷等下载目录打造，自动屏蔽未完成分片与下载配置碎片，聚焦压缩包、影音电子书与零散文档分类整理'
    ),
    version: '1.0.0',
    persona: t('网盘重度下载用户与数字资源收藏者'),
    category: 'office',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/><polyline points="10 13 12 15 14 13"/><line x1="12" y1="9" x2="12" y2="15"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-压缩包与资料合集'),
        children: [{ name: t('综合资源压缩包') }, { name: t('软件与固件安装包') }]
      },
      {
        name: t('02-影音与电子书'),
        children: [{ name: t('下载视频与音频') }, { name: t('电子书与课程资料') }]
      },
      {
        name: t('03-图片与零散文档'),
        children: [{ name: t('办公文档与PDF') }, { name: t('图片与设计素材') }]
      }
    ],
    extensionWeights: {
      '.zip': 0.16,
      '.rar': 0.1,
      '.7z': 0.08,
      '.mp4': 0.14,
      '.mkv': 0.06,
      '.pdf': 0.12,
      '.epub': 0.06,
      '.docx': 0.06,
      '.xlsx': 0.04,
      '.jpg': 0.06,
      '.png': 0.06,
      '.mp3': 0.06
    },
    matchMarkers: {
      anyOf: [
        'baidunetdiskdownload',
        'quarkdownload',
        'alipan',
        'aliyunpan',
        '115download',
        'pikpak',
        'thunderdownload'
      ],
      combo: ['xltd', 'downloading', 'baiduyunguanjia'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-1',
        type: 'extension',
        value: '.zip',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-2',
        type: 'extension',
        value: '.rar',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-3',
        type: 'extension',
        value: '.7z',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-4',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-5',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-6',
        type: 'extension',
        value: '.pdf',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-7',
        type: 'extension',
        value: '.epub',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-8',
        type: 'extension',
        value: '.docx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-9',
        type: 'extension',
        value: '.xlsx',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-10',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-11',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-common-12',
        type: 'extension',
        value: '.mp3',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-dir-1',
        type: 'directory',
        value: 'downloading',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-dir-2',
        type: 'directory',
        value: 'temp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-dir-3',
        type: 'directory',
        value: 'cache',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-dir-4',
        type: 'directory',
        value: '.downloading',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-ext-1',
        type: 'extension',
        value: '.xltd',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-ext-2',
        type: 'extension',
        value: '.td',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-ext-3',
        type: 'extension',
        value: '.crdownload',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-ext-4',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-ext-5',
        type: 'extension',
        value: '.aria2',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-ext-6',
        type: 'extension',
        value: '.downloading',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.cloud-drive-downloads-ignore-wc-1',
        type: 'wildcard',
        value: '*.td.cfg',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'MIXED_INBOX',
    enabledWorkspacePlugins: ['archive_vfs_parser', 'perception_nsfw']
  },
  {
    id: 'builtin.workflow.game-highlights-clips',
    templateId: 'tpl_game_highlights_clips',
    templateType: 'workflow',
    targetIdentityIds: ['id.hobby.gamer', 'id.scene.screenshots_recordings'],
    name: t('NVIDIA / Medal / Outplayed 游戏高光录屏库'),
    summary: t(
      '专为 NVIDIA ShadowPlay、GeForce Experience、Medal、Outplayed 与 Radeon ReLive 游戏录屏目录打造，自动屏蔽元数据与缓存碎片，聚焦精彩击杀回放与游戏截图整理'
    ),
    version: '1.0.0',
    persona: t('游戏玩家、电竞剪辑创作者与直播切片整理者'),
    category: 'entertainment',
    icon_svg:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="20" height="12" rx="4"/><line x1="6" y1="12" x2="10" y2="12"/><line x1="8" y1="10" x2="8" y2="14"/><circle cx="15.5" cy="11" r="1"/><circle cx="17.5" cy="13" r="1"/></svg>',
    naming_pattern: t('[业务归属]_[主题名称]'),
    naming_template: `[{TAG:${concept('文件类型')}}]{SMART_NAME}_{CRE:YYYYMMDD}`,
    preset_directory_tree: [
      {
        name: t('01-精彩击杀与高光片段'),
        children: [{ name: t('团战与五杀回放') }, { name: t('搞笑与整活瞬间') }]
      },
      {
        name: t('02-游戏截图与战绩'),
        children: [{ name: t('战绩结算截图') }, { name: t('风景与角色截图') }]
      },
      {
        name: t('03-待剪辑与分享'),
        children: [{ name: t('待剪辑素材池') }, { name: t('已导出分享成片') }]
      }
    ],
    extensionWeights: {
      '.mp4': 0.45,
      '.mkv': 0.15,
      '.webm': 0.1,
      '.mov': 0.05,
      '.png': 0.15,
      '.jpg': 0.1
    },
    matchMarkers: {
      anyOf: ['overwolf', 'outplayed', 'geforce experience'],
      combo: ['medal', 'nvidia', 'shadowplay', 'radeon relive', 'geforce'],
      minComboHits: 2
    },
    customIncludeRules: [
      {
        id: 'builtin.workflow.game-highlights-clips-common-1',
        type: 'extension',
        value: '.mp4',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-common-2',
        type: 'extension',
        value: '.mkv',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-common-3',
        type: 'extension',
        value: '.webm',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-common-4',
        type: 'extension',
        value: '.mov',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-common-5',
        type: 'extension',
        value: '.png',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-common-6',
        type: 'extension',
        value: '.jpg',
        isActive: true,
        isSystem: true
      }
    ],
    customExcludeRules: [
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-dir-1',
        type: 'directory',
        value: 'Temp',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-dir-2',
        type: 'directory',
        value: 'Cache',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-dir-3',
        type: 'directory',
        value: 'Logs',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-dir-4',
        type: 'directory',
        value: 'Thumbnails',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-dir-5',
        type: 'directory',
        value: 'Metadata',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-ext-1',
        type: 'extension',
        value: '.json',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-ext-2',
        type: 'extension',
        value: '.log',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-ext-3',
        type: 'extension',
        value: '.bak',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-ext-4',
        type: 'extension',
        value: '.part',
        isActive: true,
        isSystem: true
      },
      {
        id: 'builtin.workflow.game-highlights-clips-ignore-ext-5',
        type: 'extension',
        value: '.nv-meta',
        isActive: true,
        isSystem: true
      }
    ],
    aiPresetKey: 'VIDEO_CREATOR'
  }
]

/** 纯音频媒介扩展集合（排除纯乐谱 .mid/.midi，§3.2 冻结清单） */
const AUDIO_MEDIA_EXTS: ReadonlySet<string> = new Set([
  '.mp3',
  '.wav',
  '.flac',
  '.m4a',
  '.m4b',
  '.aac',
  '.ogg',
  '.wma',
  '.opus',
  '.amr',
  '.ape',
  '.dsf',
  '.dff',
  '.aif',
  '.aiff',
  '.caf',
  '.wv',
  '.mka'
])

/** 视频媒介扩展集合（.ts 仅在 mediaFlags.tsAsVideo 白名单下计入，§3.2 冻结清单） */
const VIDEO_MEDIA_EXTS: ReadonlySet<string> = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.avi',
  '.wmv',
  '.flv',
  '.webm',
  '.rmvb',
  '.m2ts',
  '.mts',
  '.3gp',
  '.m4v',
  '.insv',
  '.vob',
  '.f4v',
  '.divx',
  '.rm'
])

/** Office 文档媒介扩展集合（§3.2 冻结清单） */
const OFFICE_MEDIA_EXTS: ReadonlySet<string> = new Set([
  '.doc',
  '.docx',
  '.docm',
  '.ppt',
  '.pptx',
  '.pptm',
  '.pps',
  '.ppsx',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.xlsb',
  '.wps',
  '.et',
  '.dps',
  '.odt',
  '.ods',
  '.odp'
])

/** 多义/非媒介消歧后缀：一律不参与媒介猜想（防 .dts 等后缀误触发 ASR，§3.2） */
const NON_MEDIA_AMBIGUOUS_EXTS: ReadonlySet<string> = new Set([
  '.dts',
  '.mod',
  '.dat',
  '.svg',
  '.svgz',
  '.iso'
])

/** 门禁自动填充常量 (§3.2 [V12-E12]) */
const DEFAULT_VIDEO_ASR_FILL_SEC = 30
const DEFAULT_AUDIO_ASR_FILL_SEC = 60

/** 工作流媒介扩展集合提取结果 */
interface WorkflowMediaFlags {
  hasVideo: boolean
  hasAudio: boolean
  hasOffice: boolean
}

/**
 * 提取工作流真实媒介扩展集合（正权重 extensionWeights ∪ customIncludeRules 字面量后缀 − customExcludeRules）
 * 显式消歧：.ts 仅在 mediaFlags.tsAsVideo === true 时计入视频；.dts/.mod/.dat/.svg/.svgz/.iso 一律不参与媒介猜想
 */
function collectWorkflowMediaExtensionSet(def: LocalWorkflowDefinition): WorkflowMediaFlags {
  const positive = new Set<string>()
  for (const [ext, weight] of Object.entries(def.extensionWeights || {})) {
    if (typeof weight === 'number' && weight > 0) positive.add(ext.toLowerCase())
  }
  for (const rule of def.customIncludeRules || []) {
    const value = typeof rule === 'string' ? rule : (rule as IFilterRule).value
    if (typeof value === 'string' && value.startsWith('.')) positive.add(value.toLowerCase())
  }
  const excluded = new Set<string>()
  for (const rule of def.customExcludeRules || []) {
    const value = typeof rule === 'string' ? rule : (rule as IFilterRule).value
    if (typeof value === 'string' && value.startsWith('.')) excluded.add(value.toLowerCase())
  }
  const tsAsVideo = def.mediaFlags?.tsAsVideo === true
  let hasVideo = false
  let hasAudio = false
  let hasOffice = false
  for (const ext of positive) {
    if (excluded.has(ext) || NON_MEDIA_AMBIGUOUS_EXTS.has(ext)) continue
    if (AUDIO_MEDIA_EXTS.has(ext)) {
      hasAudio = true
      continue
    }
    if (ext === '.ts') {
      if (tsAsVideo) hasVideo = true
      continue
    }
    if (VIDEO_MEDIA_EXTS.has(ext)) {
      hasVideo = true
      continue
    }
    if (OFFICE_MEDIA_EXTS.has(ext)) {
      hasOffice = true
    }
  }
  return { hasVideo, hasAudio, hasOffice }
}

/** 媒介门禁候选形状（声明态构建期转换的输入与输出） */
export interface WorkflowMediaGateCandidate {
  baseAIConfig: LocalWorkspaceAIConfig
  workflowPluginDefaults: WorkspacePluginId[]
}

/**
 * 有序媒介门禁转换 (§3.2，仅在声明配置生成阶段执行，运行时绝不覆盖用户 pluginOverrides)：
 * 严格执行顺序 Stage 1 规则③（ASR 插件联动，防与规则①②交叉死锁）➔ Stage 2 规则①（视频伴音 ASR）
 * ➔ Stage 3 规则②（纯音频 ASR）➔ Stage 4 规则④（Office 封面单向防废算门禁）
 */
export function applyExtensionWeightsMediaGate(
  def: LocalWorkflowDefinition,
  candidate: WorkflowMediaGateCandidate
): WorkflowMediaGateCandidate {
  const media = collectWorkflowMediaExtensionSet(def)
  const baseAIConfig: LocalWorkspaceAIConfig = { ...candidate.baseAIConfig }
  const workflowPluginDefaults: WorkspacePluginId[] = [...candidate.workflowPluginDefaults]

  // Stage 1 — 规则③（ASR 插件联动，必须最先执行）
  if (!media.hasVideo && !media.hasAudio) {
    const idx = workflowPluginDefaults.indexOf('asr_sensevoice_onnx')
    if (idx !== -1) workflowPluginDefaults.splice(idx, 1)
  } else if (!workflowPluginDefaults.includes('asr_sensevoice_onnx')) {
    workflowPluginDefaults.push('asr_sensevoice_onnx')
  }

  // Stage 2 — 规则①（视频伴音 ASR：无视频归 0；含视频且开启 ASR 时补 30s）
  if (!media.hasVideo) {
    baseAIConfig.videoAsrDurationSec = 0
  } else if (
    workflowPluginDefaults.includes('asr_sensevoice_onnx') &&
    baseAIConfig.videoAsrDurationSec === 0
  ) {
    baseAIConfig.videoAsrDurationSec = DEFAULT_VIDEO_ASR_FILL_SEC
  }

  // 无视频素材的主题不保留长视界默认值，避免给纯文档/图库流无意义地拉长分析范围
  if (!media.hasVideo) {
    baseAIConfig.videoAnalyzeDurationSec = 300
  }

  // Stage 3 — 规则②（纯音频 ASR：无音频归 0；含纯音频且开启 ASR 时补 60s）
  if (!media.hasAudio) {
    baseAIConfig.audioAnalysisDurationSec = 0
  } else if (
    workflowPluginDefaults.includes('asr_sensevoice_onnx') &&
    baseAIConfig.audioAnalysisDurationSec === 0
  ) {
    baseAIConfig.audioAnalysisDurationSec = DEFAULT_AUDIO_ASR_FILL_SEC
  }

  // Stage 4 — 规则④（Office 封面单向防废算门禁：无 Office 强制 false，含 Office 允许工作流主动设 false）
  if (!media.hasOffice) {
    baseAIConfig.enableOfficeCover = false
  }

  return { baseAIConfig, workflowPluginDefaults }
}

/**
 * 构建期只读一致性断言 (§3.2 Stage 5)：
 * 有音视频必须启用语音识别插件且对应时长 > 0，无 Office 必关封面；失败抛错阻断构建
 */
export function validateWorkflowMediaConsistency(
  def: LocalWorkflowDefinition,
  final: WorkflowMediaGateCandidate
): void {
  const media = collectWorkflowMediaExtensionSet(def)
  if (media.hasVideo || media.hasAudio) {
    if (!final.workflowPluginDefaults.includes('asr_sensevoice_onnx')) {
      throw new Error(
        `[WorkflowMediaGate] 工作流 ${def.id} 含音视频扩展但未启用 asr_sensevoice_onnx 插件` // i18n-disable-line: 构建期内部断言，非用户 UI 文案
      )
    }
    if (
      !(
        final.baseAIConfig.videoAsrDurationSec > 0 ||
        final.baseAIConfig.audioAnalysisDurationSec > 0
      )
    ) {
      throw new Error(`[WorkflowMediaGate] 工作流 ${def.id} 含音视频扩展但视频/音频 ASR 时长均为 0`) // i18n-disable-line: 构建期内部断言，非用户 UI 文案
    }
  }
  if (!media.hasOffice && final.baseAIConfig.enableOfficeCover) {
    throw new Error(
      `[WorkflowMediaGate] 工作流 ${def.id} 无 Office 扩展却开启封面渲染（防 LibreOffice 废算）` // i18n-disable-line: 构建期内部断言，非用户 UI 文案
    )
  }
}

/** 官方工作流预设版本号：v2 = 7 大画像簇个性化基线（§6.1 SLICE-03）；v3 = 补齐默认提示词（§9）；v4 = 纳入最小单元识别开关与提示词 */
export const CURRENT_WORKFLOW_PRESET_VERSION = 4

/**
 * 组装单套工作流就绪配置：
 * 继承链 = getWorkflowAiPresets()[def.aiPresetKey] ➔ def.aiOverrides ➔ applyExtensionWeightsMediaGate
 * ➔ validateWorkflowMediaConsistency ➔ 烘焙携带 presetVersion: CURRENT_WORKFLOW_PRESET_VERSION 的 WorkspaceConfigReady
 * namingPattern / namingTemplate 由顶层字段权威承载，derivedSnapshot 已彻底删除。
 */
const buildWorkspaceConfig = (
  def: LocalWorkflowDefinition,
  presets: Record<WorkflowAIPresetKey, WorkflowAIPreset>
): WorkspaceConfigReady => {
  const preset = presets[def.aiPresetKey]
  const baseAi: LocalWorkspaceAIConfig = { ...preset.baseAIConfig, ...(def.aiOverrides || {}) }
  const workflowPluginDefaults: WorkspacePluginId[] = [
    ...(def.enabledWorkspacePlugins ?? preset.workflowPluginDefaults)
  ]
  const gated = applyExtensionWeightsMediaGate(def, {
    baseAIConfig: baseAi,
    workflowPluginDefaults
  })
  validateWorkflowMediaConsistency(def, gated)
  return {
    schemaVersion: 1,
    status: 'ready',
    policyVersion: 1,
    presetVersion: CURRENT_WORKFLOW_PRESET_VERSION,
    workflowId: def.id,
    defaultLayout: def.defaultLayout ?? preset.defaultLayout ?? 'all-row',
    customExcludeRules: def.customExcludeRules,
    customIncludeRules: def.customIncludeRules,
    // 【窄边界适配】Group A 合流后 WorkspaceConfigReady.baseAIConfig 切换为 WorkspaceAIConfig，删除本断言
    baseAIConfig: gated.baseAIConfig as unknown as BaseAIConfig,
    workflowPluginDefaults: gated.workflowPluginDefaults,
    extensionWeights: def.extensionWeights,
    ...(def.matchMarkers ? { matchMarkers: def.matchMarkers } : {}),
    configuredAt: 1762425600000
  } as WorkspaceConfigReady
}

/** 官方预置工作流本地事实源工厂 (返回 78 套内存态工作流实体) */
export const LOCAL_WORKFLOW_SOURCE = (): Array<{
  id: string
  user_id: null
  author: 'Firefly Official'
  name: string
  version: '1.0.0'
  persona: string
  category: 'office' | 'creative' | 'entertainment'
  summary: string
  source: 'official'
  status: 'published'
  workspace_config: WorkspaceConfigReady
  naming_pattern: string
  naming_template: string
  preset_directory_tree: DirectoryTreeNode[]
  preview_tree: null
  icon_svg: string
  /** 稳定模板 ID（烘焙管线派生模板目录的唯一事实源，见 scripts/generate-extra-configs.js） */
  templateId?: string
  /** 模板类型（分类 / 工作流），烘焙期物化为 structures.meta.json 的 template_type */
  templateType?: 'classification' | 'workflow'
  /** 目标身份 ID（烘焙期物化为模板 target_identities） */
  targetIdentityIds?: string[]
}> => {
  const presets = getWorkflowAiPresets()
  return getWorkflowDefinitions().map(def => ({
    id: def.id,
    templateId: def.templateId,
    templateType: def.templateType,
    targetIdentityIds: def.targetIdentityIds,
    user_id: null,
    author: 'Firefly Official',
    name: def.name,
    version: '1.0.0',
    persona: def.persona,
    category: def.category,
    summary: def.summary,
    source: 'official',
    status: 'published',
    workspace_config: buildWorkspaceConfig(def, presets),
    naming_pattern: def.naming_pattern,
    naming_template: def.naming_template,
    preset_directory_tree: def.preset_directory_tree,
    preview_tree: null,
    icon_svg: def.icon_svg
  }))
}

/**
 * 从官方预置工作流目录树收集声明了 `conceptCodes` 的节点，
 * 返回 `normalizeLogicalPath(fullPath) -> deduplicated conceptCodes[]` 映射表，
 * 供批量整理向量编排器按当前语言从 `tag_aliases` 物化注入 `templateKeywordsMap`（#162）。
 */
export function buildPresetDirectoryConceptCodesMap(): Map<string, string[]> {
  const result = new Map<string, Set<string>>()

  const walk = (nodes: DirectoryTreeNode[] | undefined, parentPath: string) => {
    if (!nodes || nodes.length === 0) return
    for (const node of nodes) {
      const seg = (node.name || '').trim()
      if (!seg) continue
      const fullPath = parentPath ? `${parentPath}/${seg}` : seg
      if (node.conceptCodes && node.conceptCodes.length > 0) {
        const key = normalizeLogicalPath(fullPath)
        let codeSet = result.get(key)
        if (!codeSet) {
          codeSet = new Set<string>()
          result.set(key, codeSet)
        }
        for (const code of node.conceptCodes) {
          if (code) codeSet.add(code)
        }
      }
      if (node.children && node.children.length > 0) {
        walk(node.children, fullPath)
      }
    }
  }

  for (const def of getWorkflowDefinitions()) {
    walk(def.preset_directory_tree, '')
  }

  const normalized = new Map<string, string[]>()
  for (const [key, codes] of result) {
    normalized.set(key, Array.from(codes))
  }
  return normalized
}

/** 兼容别名：与旧事实源工厂签名对齐 */
export const LOCAL_WORKFLOW_CONFIG_SOURCE = LOCAL_WORKFLOW_SOURCE
