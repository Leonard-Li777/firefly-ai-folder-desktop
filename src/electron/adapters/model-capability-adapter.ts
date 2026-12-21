/**
 * 模型能力适配器实现
 * 将模型能力检测 API 适配到核心引擎
 */

import * as path from 'path'
import { EventEmitter } from 'events'
import {
  LogCategory,
  logger,
  FileCategory,
  isCategory,
  isDecodableImage,
  getExtensionsByCategory,
  getFileCategory
} from '@firefly/shared'

import { IModelCapabilityAdapter } from '@firefly/core-engine'
import type {
  AICapabilities,
  AIClassificationResult,
  IModelCapabilityInfo,
  TModelCapabilityType,
  IModelCapability,
  ExtendedAIServiceConfig
} from '@firefly/types'
import { ConfigOrchestrator } from '@app/electron/config/config-orchestrator'
import { modelCapabilityDetector } from '../runtime-services/llama/model-capability-detector'
import { unifiedModelManager } from '../runtime-services/llama/unified-model-manager'
// PRD-0044：本地模型身份唯一真相 = 萤核AI引擎桥接快照（SELECTED_MODEL_ID 配置键已删除）
import { engineBridgeService } from '../runtime-services/engine-bridge'
/**
 * 分析类型枚举
 */
export enum AnalysisType {
  /** 完整AI分析 - 模型支持该文件类型 */
  FULL_AI = 'full-ai',
  /** 基础分析 - 仅文件名和元数据 */
  METADATA_ONLY = 'metadata-only',
  /** 降级分析 - 模型部分支持 */
  DEGRADED = 'degraded',
  /** 错误分析 - 分析失败 */
  ERROR = 'error'
}

/**
 * 能力适配结果接口
 */
export interface ICapabilityAdaptedResult {
  /** 分析结果 */
  result: AIClassificationResult
  /** 分析类型 */
  analysisType: AnalysisType
  /** 使用的模型ID */
  modelId?: string
  /** 模型能力信息 */
  modelCapabilities?: IModelCapabilityInfo
  /** 支持的能力类型 */
  supportedCapability?: IModelCapability
  /** 分析限制说明 */
  limitations: string[]
  /** 用户提示信息 */
  userMessage: string
  /** 置信度调整说明 */
  confidenceNote?: string
  /** 处理时间（毫秒） */
  processingTime: number
  /** 是否需要用户确认 */
  requiresConfirmation: boolean
}

/**
 * 文件分析上下文接口
 */
export interface IFileAnalysisContext {
  /** 文件路径 */
  filePath: string
  /** 文件名 */
  fileName: string
  /** 文件扩展名 */
  fileExtension: string
  /** 文件大小（字节） */
  fileSize: number
  /** MIME类型 */
  mimeType?: string
  /** 内容预览 */
  contentPreview?: string
  /** 文件元数据 */
  metadata?: Record<string, unknown>
  /** 创建时间 */
  createdAt?: Date
  /** 修改时间 */
  modifiedAt?: Date
}

/**
 * 模型能力匹配结果
 */
export interface IModelCapabilityMatch {
  /** 是否匹配 */
  matches: boolean
  /** 匹配的能力类型 */
  capabilityType?: TModelCapabilityType
  /** 匹配的能力对象 */
  capability?: IModelCapability
  /** 匹配度评分（0-100） */
  matchScore: number
  /** 支持的文件格式 */
  supportedFormats: string[]
  /** 不支持的原因 */
  unsupportedReason?: string
  /** 建议的替代方案 */
  alternatives: string[]
}

/**
 * 模型大小限制配置
 */
interface ModelSizeLimits {
  /** 最大上下文长度 */
  maxCtx: number
  /** 最大输出 token 数 */
  maxPredict: number
  /** 上下文安全系数（用于从官方值计算实际值） */
  ctxSafetyFactor: number
}

/**
 * 解析模型参数大小（返回 B 数量）
 * @param parameterSize 参数大小字符串（如 "4B", "27B", "0.5B"）
 */
function parseParameterSize(parameterSize: string): number {
  const match = parameterSize.match(/^([\d.]+)\s*B$/i)
  if (match) {
    return parseFloat(match[1])
  }
  // 尝试直接解析数字
  const num = parseFloat(parameterSize)
  if (!isNaN(num)) {
    return num
  }
  return 4 // 默认返回 4B
}

/**
 * 根据模型参数大小获取限制配置
 * @param paramSizeB 参数大小（B）
 */
function getModelSizeLimits(paramSizeB: number): ModelSizeLimits {
  // 小模型（< 4B）：推理快但上下文小
  if (paramSizeB < 4) {
    return {
      maxCtx: 8192,
      maxPredict: 2048,
      ctxSafetyFactor: 0.25
    }
  }
  // 中等模型（4B - 14B）：平衡点
  if (paramSizeB <= 14) {
    return {
      maxCtx: 16384,
      maxPredict: 4096,
      ctxSafetyFactor: 0.5
    }
  }
  // 大模型（> 14B）：推理慢，需要更保守的限制
  return {
    maxCtx: 8192,
    maxPredict: 2048,
    ctxSafetyFactor: 0.25
  }
}

/**
 * 模型能力适配器 (核心引擎专用)
 */
export class ModelCapabilityAdapter extends EventEmitter implements IModelCapabilityAdapter {
  private analysisCache = new Map<string, ICapabilityAdaptedResult>()

  constructor() {
    super()
  }

  async detectCapabilities(config: ExtendedAIServiceConfig): Promise<AICapabilities> {
    return modelCapabilityDetector.detectCapabilities(config)
  }

  getCachedCapabilities(): AICapabilities | null {
    return modelCapabilityDetector.getCachedCapabilities()
  }

  async getCapabilities(): Promise<AICapabilities> {
    const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
    if (aiServiceMode === 'cpu') {
      return {
        supportsText: true,
        supportsImage: false,
        supportsAudio: false,
        supportsVideo: false,
        maxContextSize: 2048,
        modelName: '轻量CPU引擎 (Pocket-CPU)',
        provider: 'cpu'
      }
    }
    if (aiServiceMode === 'cloud') {
      const provider = ConfigOrchestrator.getInstance().getValue<string>(
        'AI_CLOUD_PROVIDER'
      ) as string
      const model = ConfigOrchestrator.getInstance().getValue<string>(
        'AI_CLOUD_SELECTED_MODEL_ID'
      ) as string
      const serviceConfig = {
        mode: 'cloud' as const,
        cloud: { provider, model: model || 'unknown', apiKey: '', baseUrl: '' },
        local: {
          modelId: '',
          modelPath: '',
          contextLength: 4096,
          contextSize: 4096,
          gpuLayers: 0,
          port: 0
        },
        retryConfig: {
          modelLoadMaxRetries: 0,
          modelLoadTimeout: 0,
          healthCheckMaxFailures: 0,
          healthCheckInterval: 0,
          aiRequestTimeout: 0
        },
        configVersion: '',
        lastUpdated: new Date()
      } as any
      return modelCapabilityDetector.detectCapabilities(serviceConfig)
    } else {
      // PRD-0044：本地分支模型身份改读引擎桥接快照的当前加载模型（原 SELECTED_MODEL_ID 已删除）
      const snapshot = engineBridgeService.getSnapshot()
      const modelId = snapshot.model || ''
      const modelName = snapshot.modelName || ''

      // 构建假的 serviceConfig 来适配 detector
      const modelConfig = this.resolveLocalModelConfig()
      const engineMm = this.resolveEngineMultimodalInfo()
      const mmprojFile = modelConfig?.files?.find((f: any) => f.type === 'mmproj')
      const mmprojPath =
        engineMm?.isMultiModal === false
          ? undefined
          : engineMm?.mmprojPath ||
            (typeof modelConfig?.mmproj === 'string' ? modelConfig.mmproj : undefined) ||
            modelConfig?.mmprojPath ||
            mmprojFile?.name
      const baseModelId = modelId.split(/[/\\]/).pop() || modelId
      const isKnownVisionModel =
        /minicpm-v|qwen.*vl|llava|internvl|cogvlm|glm-4v|vision|omni/i.test(
          `${baseModelId} ${modelName}`
        )
      const isMultiModal =
        engineMm !== null
          ? engineMm.isMultiModal
          : isKnownVisionModel || modelConfig?.isMultiModal === true || !!mmprojPath
      const rawCapabilities: string[] =
        Array.isArray(engineMm?.capabilities) && engineMm.capabilities.length > 0
          ? engineMm.capabilities
          : Array.isArray(modelConfig?.capabilities) && modelConfig.capabilities.length > 0
            ? modelConfig.capabilities
            : []
      const capSet = new Set(
        rawCapabilities
          .map(c => (typeof c === 'string' ? c : (c as any)?.type || '').toUpperCase().trim())
          .filter(Boolean)
      )
      if (isMultiModal) {
        capSet.add('TEXT')
        if (!capSet.has('IMAGE') && !capSet.has('VISION')) {
          capSet.add('IMAGE')
        }
      } else if (engineMm?.isMultiModal === false) {
        capSet.delete('IMAGE')
        capSet.delete('VISION')
      }
      const mergedCapabilities = Array.from(capSet)
      const serviceConfig = {
        mode: 'local' as const,
        local: {
          modelId: modelId,
          modelPath: '',
          mmprojPath: mmprojPath,
          contextLength: modelConfig?.contextLength || 4096,
          contextSize: modelConfig?.contextLength || 4096,
          gpuLayers: 0,
          port: 0,
          capabilities: mergedCapabilities
        },
        cloud: { provider: '' as any, model: '', apiKey: '', baseUrl: '' },
        retryConfig: {
          modelLoadMaxRetries: 0,
          modelLoadTimeout: 0,
          healthCheckMaxFailures: 0,
          healthCheckInterval: 0,
          aiRequestTimeout: 0
        },
        configVersion: '',
        lastUpdated: new Date()
      } as any
      return modelCapabilityDetector.detectCapabilities(serviceConfig)
    }
  }

  /**
   * 判断当前生效模型是否属于 MNN-Pocket 系列（单一事实源）
   * 仅基于模型身份判定，与 AI_SERVICE_MODE 无关，且严格匹配 mnn-pocket（严禁放宽为模糊 pocket）。
   */
  async isMnnPocketModel(): Promise<boolean> {
    const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
    const caps = await this.getCapabilities()
    const parts: string[] = [
      caps?.modelName || '',
      (caps as any)?.modelId || '',
      (caps as any)?.modelPath || ''
    ]
    if (aiServiceMode !== 'cloud' && caps?.provider !== 'cloud') {
      const snapshot = engineBridgeService.getSnapshot()
      if (snapshot?.model) parts.push(snapshot.model)
      if (snapshot?.modelName) parts.push(snapshot.modelName)
    }
    return parts.join(' ').toLowerCase().includes('mnn-pocket')
  }

  async checkFileTypeSupport(fileType: string, filePath?: string): Promise<boolean> {
    try {
      const filename = filePath || fileType
      const capabilities = await this.getCapabilities()

      const isImage =
        fileType === 'image' ||
        isCategory(filename, FileCategory.IMAGE) ||
        isCategory(fileType, FileCategory.IMAGE)

      if (isImage) {
        if (fileType === 'image' || isDecodableImage(filename) || isDecodableImage(fileType)) {
          return capabilities.supportsImage
        }
        return false
      }

      const isAudio =
        fileType === 'audio' ||
        isCategory(filename, FileCategory.AUDIO) ||
        isCategory(fileType, FileCategory.AUDIO)
      if (isAudio) return capabilities.supportsAudio

      const isVideo =
        fileType === 'video' ||
        isCategory(filename, FileCategory.VIDEO) ||
        isCategory(fileType, FileCategory.VIDEO)
      if (isVideo) return capabilities.supportsVideo

      // 默认都支持文本类
      return capabilities.supportsText
    } catch (error) {
      logger.error(LogCategory.MODEL_CAPABILITY_ADAPTER, '检查文件类型支持失败:', error)
      return false
    }
  }

  /**
   * PRD-0044：按模型标识（id 或展示名）反查包内模型元数据；
   * 本地模型身份唯一真相为萤核AI引擎桥接快照，desktop 不再持久化 SELECTED_MODEL_ID
   *
   * ⚠️ 必须容忍「原始模型路径」形态。引擎桥接快照的 `model` 有两种形态
   * （见 engine-bridge-service.resolveDisplayModelPair 的四级优先级）：
   *   - 目录条目 id（P2/P3/P4，如 `OpenBMB/MiniCPM-V-4.6-gguf:Q4_K_M`）
   *   - 引擎 current_model 原始路径（P1 运行态，如
   *     `D:\llm\hub\models\OpenBMB\MiniCPM-V-4.6-gguf\MiniCPM-V-4_6-Q4_K_M.gguf`）
   * 若只按 id / name 精确匹配，原始路径形态必然落空 ⇒ 返回 undefined ⇒
   * `getCapabilities()` 的 `mmprojPath` 与 `capabilities` 双双为空 ⇒ 能力探测退化为
   * 「无视觉」（supportsImage=false）⇒ 图片被误判为非多模态文件，永远拿不到
   * multimodalContent。故此处补一级「路径形态」回退匹配。
   */
  private findLocalModelConfig(modelId: string): any | undefined {
    if (!modelId) return undefined
    unifiedModelManager.ensureLoaded()
    // 引擎槽位契约为 `<id>@<source>`；getModelById 已支持解析后缀并按 id+source 精确匹配。
    // 严禁无条件 `split('@')[0]` 丢弃 source —— 同 id 双源（huggingface/modelscope）配置
    // 会被误取第一个，触发 "仅返回第一个匹配" 告警且可能命中错误来源的物理路径。
    const cleanId = modelId.split('@')[0]
    const sourceQualifiedId = this.resolveSourceQualifiedId(modelId)
    const direct = (unifiedModelManager.getModelById(sourceQualifiedId) ||
      unifiedModelManager.getModelById(modelId) ||
      unifiedModelManager.getAllModels().find(m => m.name === cleanId || m.name === modelId)) as any
    if (direct) return direct
    return this.findLocalModelConfigByPathLike(modelId)
  }

  /**
   * 为「不含 source 后缀」的干净 id 补齐引擎当前激活槽位的 `<id>@<source>`。
   * 引擎状态快照的 model/modelName 由目录解析器剥掉了 source，但 raw 槽位字段
   * （active_language_model / active_embedding_model）保留完整契约值，是 source 的权威来源。
   * 入参已带 @source、或槽位为原始物理路径（无 @）时保持原样，交由上层回退逻辑处理。
   */
  private resolveSourceQualifiedId(modelId: string): string {
    if (modelId.includes('@')) return modelId
    const raw = engineBridgeService.getSnapshot().raw as Record<string, unknown> | undefined
    const slots = [raw?.active_language_model, raw?.active_embedding_model]
    // 目录解析器用小写匹配槽位但返回原始大小写 id（见 EngineModelCatalogResolver.matchSlotToCatalog），
    // 故此处必须大小写不敏感比较，否则 source 补齐静默失效、退化为双源取第一个。
    const normalizedTarget = modelId.toLowerCase()
    for (const slot of slots) {
      if (typeof slot !== 'string') continue
      const atIndex = slot.lastIndexOf('@')
      if (atIndex > 0 && slot.slice(0, atIndex).toLowerCase() === normalizedTarget) return slot
    }
    return modelId
  }

  /**
   * 解析「当前本地模型」在包内目录中的元数据。
   *
   * 依次尝试调用方显式指定标识 → 引擎快照的 `model` → 引擎快照的 `modelName`，
   * 以覆盖快照 `model` 可能为原始路径的形态（见 findLocalModelConfig）。
   *
   * @param explicitModelId 调用方显式指定的模型标识（优先级最高）
   */
  private resolveLocalModelConfig(explicitModelId?: string): any | undefined {
    if (explicitModelId) {
      return (
        this.findLocalModelConfig(explicitModelId) ||
        engineBridgeService.getCachedEngineModelMeta?.(explicitModelId) ||
        undefined
      )
    }
    const snapshot = engineBridgeService.getSnapshot()
    const candidates = [snapshot.model, snapshot.modelName].filter(
      (v): v is string => typeof v === 'string' && v.length > 0
    )
    for (const candidate of candidates) {
      const hit = this.findLocalModelConfig(candidate)
      if (hit) return hit
    }
    return engineBridgeService.getCachedEngineModelMeta?.() || undefined
  }

  /**
   * 读取引擎桥接层缓存的权威多模态能力信号（优先级高于可能陈旧的 SQLite LOCAL_MODEL_CONFIGS）：
   * 1. `snapshot.activeMmproj`（引擎状态直接上报或由 `/api/models` 物理扫描派生的 mmproj 路径）；
   * 2. `engineBridgeService.getDownloadedModelCapabilities()`（`/api/models` 物理磁盘扫描的 `isMultiModal` / `mmprojLocalPath`）；
   * 3. `engineBridgeService.getCachedEngineModelMeta()`（引擎侧权威 `/api/models/meta` 目录定义）。
   */
  private resolveEngineMultimodalInfo(explicitModelId?: string): {
    isMultiModal: boolean
    mmprojPath?: string
    capabilities?: string[]
  } | null {
    const engineMeta = engineBridgeService.getCachedEngineModelMeta?.(explicitModelId)
    const metaCaps: string[] | undefined = Array.isArray(engineMeta?.capabilities)
      ? engineMeta.capabilities
      : undefined

    if (!explicitModelId) {
      const snapshot = engineBridgeService.getSnapshot()
      if (typeof snapshot.activeMmproj === 'string' && snapshot.activeMmproj.trim()) {
        return {
          isMultiModal: true,
          mmprojPath: snapshot.activeMmproj.trim(),
          capabilities: metaCaps
        }
      }
    }

    const downloadedCaps = engineBridgeService.getDownloadedModelCapabilities?.(explicitModelId)
    if (downloadedCaps !== null && downloadedCaps !== undefined) {
      // 物理磁盘扫描命中具体已下载条目时，其结论为三态权威真相：
      // 存在 mmprojLocalPath/isMultiModal=true -> 确定多模态；
      // 物理扫描明确无 mmproj (isMultiModal=false) -> 确定非多模态（短路静态目录与正则，防止缺 mmproj 触发 400/500）
      if (downloadedCaps.isMultiModal || downloadedCaps.mmprojLocalPath) {
        return {
          isMultiModal: true,
          mmprojPath: downloadedCaps.mmprojLocalPath,
          capabilities: metaCaps
        }
      }
      return {
        isMultiModal: false,
        capabilities: metaCaps
      }
    }

    if (engineMeta) {
      const metaHasVision =
        engineMeta.isMultiModal === true ||
        Boolean(engineMeta.mmproj) ||
        Boolean(
          metaCaps?.some(c => {
            const upper = String(c).toUpperCase()
            return upper === 'IMAGE' || upper === 'VISION'
          })
        )
      if (metaHasVision) {
        return {
          isMultiModal: true,
          mmprojPath: typeof engineMeta.mmproj === 'string' ? engineMeta.mmproj : undefined,
          capabilities: metaCaps
        }
      }
    }

    return null
  }

  /**
   * 「原始路径 / 文件名」形态 → 目录条目 的归一化回退匹配。
   *
   * 匹配顺序（均在归一化后的字符串上做确定性比较，不做相似度猜测）：
   * 1. 目录条目 id 的 `owner/repo` 段（冒号前）整体出现于路径中，多个命中取最长者
   *    （`d:/llm/hub/models/openbmb/minicpm-v-4.6-gguf/minicpm-v-4_6-q4_k_m.gguf`
   *      ⊃ `openbmb/minicpm-v-4.6-gguf`）；
   * 2. 否则退化为「基名去除非字母数字后相等」，覆盖同仓库但目录布局不同的下载。
   *
   * 之所以不做模糊匹配：MiniCPM5-2B 与 MiniCPM-V-4.6 这类同族不同底座的名字前缀高度
   * 相似，模糊匹配会把它们误判为同一模型，反而把「无视觉」的模型错判为有视觉。
   */
  private findLocalModelConfigByPathLike(identifier: string): any | undefined {
    unifiedModelManager.ensureLoaded()
    const models = unifiedModelManager.getAllModels()
    if (models.length === 0) return undefined

    const normalized = identifier.replace(/\\/g, '/').toLowerCase()
    const repoSegment = (id: string): string =>
      String(id || '')
        .split(':')[0]
        .toLowerCase()
    const canonical = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

    // 1) id 的 owner/repo 段整体出现于路径中（取最长命中，避免短 repo 抢先匹配）
    let best: any
    let bestRepoLength = 0
    for (const model of models) {
      const repo = repoSegment(model.id)
      if (repo.length > bestRepoLength && repo.length > 3 && normalized.includes(repo)) {
        best = model
        bestRepoLength = repo.length
      }
    }
    if (best) return best

    // 2) 基名归一化相等
    const basename = normalized.split('/').pop() || ''
    const stem = canonical(basename.replace(/\.[^.]+$/, ''))
    if (!stem) return undefined
    return models.find(model => {
      const ids = [model.id, model.downloadId].filter(
        (v): v is string => typeof v === 'string' && v.length > 0
      )
      return ids.some(id => {
        const tail = id.split(':')[0].split('/').pop() || ''
        return canonical(tail) === stem
      })
    })
  }

  isMultiModalModel(modelId?: string): boolean {
    const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
    if (aiServiceMode === 'cpu') {
      return false
    }
    if (aiServiceMode === 'cloud') {
      const provider = ConfigOrchestrator.getInstance().getValue<string>(
        'AI_CLOUD_PROVIDER'
      ) as string
      const model =
        modelId ||
        (ConfigOrchestrator.getInstance().getValue<string>('AI_CLOUD_SELECTED_MODEL_ID') as string)
      return modelCapabilityDetector.isMultiModalCloudModel(provider, model || 'unknown')
    } else {
      // PRD-0044：本地模型身份真相 = 引擎桥接快照；优先采信引擎物理扫描与权威目录的多模态信号
      // 防止 SQLite 中陈旧的 LOCAL_MODEL_CONFIGS（如将 Qwen3.5-0.8B 错标为 isMultiModal=false）屏蔽真实视觉能力，
      // 同时在物理扫描确认缺 mmproj 时短路返回 false，杜绝无投影器传图报错
      const engineMm = this.resolveEngineMultimodalInfo(modelId)
      if (engineMm !== null) {
        return engineMm.isMultiModal
      }

      const snapshot = engineBridgeService.getSnapshot()
      const currentModelId = modelId || snapshot.model || ''
      const currentModelName = modelId
        ? this.resolveLocalModelConfig(modelId)?.name || ''
        : snapshot.modelName || ''
      if (!currentModelId && !currentModelName) return false

      // 视觉强特征保底判定（如 MiniCPM-V, Qwen-VL, LLaVA, InternVL, CogVLM, GLM-4V, Vision, Omni 等）
      // 提取文件名防止绝对路径包含的目录名（如 firefly-omni 或 vision 目录）误触发正则
      const baseModelId = currentModelId.split(/[/\\]/).pop() || currentModelId
      const identifierForCheck = `${baseModelId} ${currentModelName}`
      if (/minicpm-v|qwen.*vl|llava|internvl|cogvlm|glm-4v|vision|omni/i.test(identifierForCheck)) {
        return true
      }

      const modelConfig = modelId
        ? this.resolveLocalModelConfig(modelId)
        : this.resolveLocalModelConfig()
      if (!modelConfig) return false

      if (modelConfig.isMultiModal === true || modelConfig.mmproj) return true
      // Wait, detectLocalCapabilities is async, but isMultiModalModel is sync!
      // I can re-use modelCapabilityDetector.isMultiModalModel(modelConfig) which is sync!
      return modelCapabilityDetector.isMultiModalModel(modelConfig as any)
    }
  }

  async isMultimodalFileType(fileType: string, filePath?: string): Promise<boolean> {
    try {
      const filename = filePath || fileType
      const isImage =
        fileType === 'image' ||
        isCategory(filename, FileCategory.IMAGE) ||
        isCategory(fileType, FileCategory.IMAGE)

      const isDecodable = isImage
        ? fileType === 'image' || isDecodableImage(filename) || isDecodableImage(fileType)
        : false

      const isAudio =
        fileType === 'audio' ||
        isCategory(filename, FileCategory.AUDIO) ||
        isCategory(fileType, FileCategory.AUDIO)

      const isVideo =
        fileType === 'video' ||
        isCategory(filename, FileCategory.VIDEO) ||
        isCategory(fileType, FileCategory.VIDEO)

      const isMultimodal = (isImage && isDecodable) || isAudio || isVideo

      if (!isMultimodal) {
        return false
      }
      return await this.checkFileTypeSupport(fileType, filePath)
    } catch (error) {
      logger.error(LogCategory.MODEL_CAPABILITY_ADAPTER, '检查多模态文件类型支持失败:', error)
      return false
    }
  }

  async checkRuntimeCapabilities(): Promise<{
    supportsVision: boolean
    supportsAudio: boolean
    supportsVideo: boolean
  }> {
    const capabilities = await this.getCapabilities()
    return {
      supportsVision: capabilities.supportsImage,
      supportsAudio: capabilities.supportsAudio,
      supportsVideo: capabilities.supportsVideo
    }
  }

  clearCache(): void {
    this.analysisCache.clear()
    modelCapabilityDetector.clearCache()
  }

  /**
   * 把「模型目录推荐值」夹到引擎真实加载的上下文窗口
   *
   * 事故背景（2026-10-29）：`recommendedConfig.numCtx` 是静态推荐值（本机为 8192），
   * 引擎 `ParamBuilder` 按显存/内存预算实际只加载了 2048，桌面端却按 8192 规划全部
   * 提示词预算，最终请求 2469 tokens 被 llama-server 以 400 拒绝。上下文预算必须
   * 以引擎运行时窗口为天花板，否则下游（正文截断、图片边长、输出上限）全部失真。
   *
   * 引擎未启动 / 未上报 `runtime_params` 时保持原推荐值，不凭空放大也不回溯退化。
   *
   * @param metadataLimit 由模型目录元数据推导出的推荐上限
   */
  private clampToEngineRuntimeContext(metadataLimit: number): number {
    const runtimeCtx = engineBridgeService.getRuntimeContextSize?.() ?? null
    if (!runtimeCtx || runtimeCtx <= 0) return metadataLimit
    if (metadataLimit <= runtimeCtx) return metadataLimit
    logger.info(
      LogCategory.MODEL_CAPABILITY_ADAPTER,
      `引擎实际上下文窗口小于推荐值，预算已下调: ${runtimeCtx} (推荐: ${metadataLimit})`
    )
    return runtimeCtx
  }

  /**
   * 把输出上限同步夹到引擎运行时上下文窗口的 25%（下限 128 tokens），
   * 避免 `recommendedConfig.numPredict`（如 2048）在 `runtimeCtx=2048` 窄窗下占满整个窗口。
   */
  private clampOutputToEngineRuntimeContext(outputLimit: number): number {
    const runtimeCtx = engineBridgeService.getRuntimeContextSize?.() ?? null
    if (!runtimeCtx || runtimeCtx <= 0) return outputLimit
    const maxSafeByRuntime = Math.max(128, Math.floor(runtimeCtx * 0.25))
    if (outputLimit <= maxSafeByRuntime) return outputLimit
    logger.info(
      LogCategory.MODEL_CAPABILITY_ADAPTER,
      `引擎实际上下文窗口小于输出推荐值，输出预算已下调: ${maxSafeByRuntime} (原限制: ${outputLimit}, 运行时上下文: ${runtimeCtx})`
    )
    return maxSafeByRuntime
  }

  async getContextLength(): Promise<number> {
    try {
      const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
      if (aiServiceMode === 'cpu') {
        return 2048
      }
      const capabilities = await this.getCapabilities()
      return capabilities.maxContextSize || 4096
    } catch (error) {
      logger.error(LogCategory.MODEL_CAPABILITY_ADAPTER, '获取上下文长度失败:', error)
      return 4096
    }
  }

  async getActualContextLimit(): Promise<number> {
    try {
      const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')

      // CPU 模式：硬上限 2048
      if (aiServiceMode === 'cpu') {
        logger.info(LogCategory.MODEL_CAPABILITY_ADAPTER, `[轻量CPU引擎] 使用固定上下文限制: 2048`)
        return 2048
      }

      // 云端模式：使用更大的上下文
      if (aiServiceMode === 'cloud') {
        const officialContext = await this.getContextLength()
        return Math.min(officialContext, 32768) // 云端限制为 32K
      }

      // 本地模式：需要更保守的限制（PRD-0044：模型身份读引擎桥接快照）
      const modelId = engineBridgeService.getSnapshot().model || ''
      if (!modelId) return this.clampToEngineRuntimeContext(4096)

      const modelConfig = this.resolveLocalModelConfig()
      if (!modelConfig) return this.clampToEngineRuntimeContext(4096)

      // 解析模型参数大小
      const paramSizeB = parseParameterSize(modelConfig.parameterSize)
      const sizeLimits = getModelSizeLimits(paramSizeB)

      // 优先使用 recommendedConfig.numCtx
      if (modelConfig.recommendedConfig?.numCtx) {
        const recommendedCtx = modelConfig.recommendedConfig.numCtx
        // 确保不超过模型大小限制
        const actualLimit = Math.min(recommendedCtx, sizeLimits.maxCtx)
        logger.info(
          LogCategory.MODEL_CAPABILITY_ADAPTER,
          `使用推荐上下文限制: ${actualLimit} (推荐: ${recommendedCtx}, 模型限制: ${sizeLimits.maxCtx})`
        )
        return this.clampToEngineRuntimeContext(actualLimit)
      }

      // 否则根据官方值和安全系数计算
      const officialContext = modelConfig.contextLength || 4096
      const calculatedLimit = Math.min(
        Math.floor(officialContext * sizeLimits.ctxSafetyFactor),
        sizeLimits.maxCtx
      )

      logger.info(
        LogCategory.MODEL_CAPABILITY_ADAPTER,
        `计算上下文限制: ${calculatedLimit} (官方: ${officialContext}, 安全系数: ${sizeLimits.ctxSafetyFactor})`
      )

      return this.clampToEngineRuntimeContext(calculatedLimit)
    } catch (error) {
      logger.error(LogCategory.MODEL_CAPABILITY_ADAPTER, '获取实际上下文限制失败:', error)
      return 4096
    }
  }

  async getSafeOutputLimit(): Promise<number> {
    try {
      const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')

      // CPU 模式：轻量引擎最大输出限制为 256
      if (aiServiceMode === 'cpu') {
        return 256
      }

      // 云端模式：允许更大的输出
      if (aiServiceMode === 'cloud') {
        return 4096
      }

      // 本地模式（PRD-0044：模型身份读引擎桥接快照）
      const modelId = engineBridgeService.getSnapshot().model || ''
      if (!modelId) return this.clampOutputToEngineRuntimeContext(2048)

      const modelConfig = this.resolveLocalModelConfig()
      if (!modelConfig) return this.clampOutputToEngineRuntimeContext(2048)

      // 解析模型参数大小
      const paramSizeB = parseParameterSize(modelConfig.parameterSize)
      const sizeLimits = getModelSizeLimits(paramSizeB)

      // 优先使用 recommendedConfig.numPredict
      if (modelConfig.recommendedConfig?.numPredict) {
        const recommendedPredict = modelConfig.recommendedConfig.numPredict
        const safeLimit = Math.min(recommendedPredict, sizeLimits.maxPredict)
        logger.info(
          LogCategory.MODEL_CAPABILITY_ADAPTER,
          `使用推荐输出限制: ${safeLimit} (推荐: ${recommendedPredict}, 模型限制: ${sizeLimits.maxPredict})`
        )
        return this.clampOutputToEngineRuntimeContext(safeLimit)
      }

      // 否则根据上下文限制计算（输出不超过上下文的 25%）
      const actualContextLimit = await this.getActualContextLimit()
      const calculatedLimit = Math.min(Math.floor(actualContextLimit * 0.25), sizeLimits.maxPredict)

      logger.info(
        LogCategory.MODEL_CAPABILITY_ADAPTER,
        `计算输出限制: ${calculatedLimit} (上下文: ${actualContextLimit})`
      )

      return this.clampOutputToEngineRuntimeContext(calculatedLimit)
    } catch (error) {
      logger.error(LogCategory.MODEL_CAPABILITY_ADAPTER, '获取安全输出限制失败:', error)
      return 2048
    }
  }

  async getModelParameterSize(): Promise<number> {
    try {
      const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
      if (aiServiceMode === 'cpu') {
        return 0.5
      }
      if (aiServiceMode === 'cloud') {
        return 0
      }

      // PRD-0044：模型身份读引擎桥接快照
      const modelId = engineBridgeService.getSnapshot().model || ''
      if (!modelId) return 0

      const modelConfig = this.resolveLocalModelConfig()
      if (!modelConfig || !modelConfig.parameterSize) return 0

      return parseParameterSize(modelConfig.parameterSize)
    } catch (error) {
      logger.error(LogCategory.MODEL_CAPABILITY_ADAPTER, '获取模型参数大小失败:', error)
      return 0
    }
  }

  /**
   * 根据模型能力分析文件
   */
  async analyzeFileWithCapabilityAdaptation(
    context: IFileAnalysisContext,
    options: {
      forceFullAnalysis?: boolean
      skipCache?: boolean
      timeout?: number
    } = {}
  ): Promise<ICapabilityAdaptedResult> {
    const startTime = Date.now()

    try {
      logger.debug(LogCategory.MODEL_CAPABILITY_ADAPTER, `开始能力适配分析: ${context.fileName}`)

      // 检查缓存
      if (!options.skipCache) {
        const cached = this.getCachedResult(context)
        if (cached) {
          logger.debug(LogCategory.MODEL_CAPABILITY_ADAPTER, `使用缓存结果: ${context.fileName}`)
          return cached
        }
      }

      // 检查模型能力匹配
      const capabilityMatch = await this.checkModelCapabilityMatch(context)

      let result: ICapabilityAdaptedResult

      if (capabilityMatch.matches && !options.forceFullAnalysis) {
        // 执行完整AI分析
        result = await this.performFullAIAnalysis(context, capabilityMatch)
      } else if (capabilityMatch.matchScore > 30) {
        // 执行降级分析
        result = await this.performDegradedAnalysis(context, capabilityMatch)
      } else {
        // 执行基础元数据分析
        result = await this.performMetadataOnlyAnalysis(context, capabilityMatch)
      }

      result.processingTime = Date.now() - startTime

      // 缓存结果
      this.cacheResult(context, result)

      logger.debug(
        LogCategory.MODEL_CAPABILITY_ADAPTER,
        `能力适配分析完成: ${context.fileName}, 类型: ${result.analysisType}, 耗时: ${result.processingTime}ms`
      )

      this.emit('analysis-completed', { context, result })

      return result
    } catch (error) {
      const processingTime = Date.now() - startTime

      logger.error(
        LogCategory.MODEL_CAPABILITY_ADAPTER,
        `能力适配分析失败: ${context.fileName}`,
        error
      )

      // 返回错误结果
      const errorResult: ICapabilityAdaptedResult = {
        result: {
          fileId: context.fileName || 'unknown',
          timestamp: new Date(),
          category: '分析失败',
          confidence: 0,
          tags: ['错误'],
          summary: `分析失败: ${error instanceof Error ? error.message : String(error)}`
        },
        analysisType: AnalysisType.ERROR,
        limitations: ['分析过程中发生错误'],
        userMessage: '文件分析失败，请稍后重试',
        processingTime,
        requiresConfirmation: false
      }

      this.emit('analysis-failed', { context, error })

      return errorResult
    }
  }

  /**
   * 检查模型能力匹配
   */
  private async checkModelCapabilityMatch(
    context: IFileAnalysisContext
  ): Promise<IModelCapabilityMatch> {
    const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
    const modelId =
      aiServiceMode === 'cpu'
        ? 'pocket-cpu'
        : aiServiceMode === 'cloud'
          ? (ConfigOrchestrator.getInstance().getValue<string>(
              'AI_CLOUD_SELECTED_MODEL_ID'
            ) as string)
          : // PRD-0044：本地模型身份真相 = 萤核AI引擎桥接快照
            engineBridgeService.getSnapshot().model || ''

    if (!modelId) {
      return {
        matches: false,
        matchScore: 0,
        supportedFormats: [],
        unsupportedReason: '没有可用的模型',
        alternatives: ['选择一个AI模型']
      }
    }

    const fileExtension = context.fileExtension.toLowerCase().replace('.', '')
    const capabilities = await this.getCapabilities()

    // 检查能力匹配
    const checkMatch = (
      type: TModelCapabilityType,
      supported: boolean
    ): IModelCapabilityMatch | null => {
      const typeCategoryMap: Record<TModelCapabilityType, FileCategory> = {
        IMAGE: FileCategory.IMAGE,
        AUDIO: FileCategory.AUDIO,
        VIDEO: FileCategory.VIDEO,
        TEXT: FileCategory.DOCUMENT
      }

      const category = typeCategoryMap[type]
      if (category && isCategory(context.fileName, category) && supported) {
        return {
          matches: true,
          capabilityType: type,
          matchScore: 100,
          supportedFormats: getExtensionsByCategory(category),
          alternatives: []
        }
      }
      return null
    }

    const matches = [
      checkMatch('IMAGE', capabilities.supportsImage),
      checkMatch('AUDIO', capabilities.supportsAudio),
      checkMatch('VIDEO', capabilities.supportsVideo),
      checkMatch('TEXT', capabilities.supportsText)
    ].filter(m => m !== null) as IModelCapabilityMatch[]

    if (matches.length > 0) {
      return matches[0]
    }

    // 检查部分匹配（相似文件类型）
    const partialMatch = this.findPartialMatch(fileExtension, capabilities)
    if (partialMatch) {
      return partialMatch
    }

    // 完全不支持
    return {
      matches: false,
      matchScore: 0,
      supportedFormats: [],
      unsupportedReason: `当前模型不支持 .${fileExtension} 文件类型`,
      alternatives: [
        '使用支持该文件类型的多模态模型',
        '手动添加文件标签',
        '转换文件格式为支持的类型'
      ]
    }
  }

  /**
   * 查找部分匹配
   */
  private findPartialMatch(
    fileExtension: string,
    capabilities: AICapabilities
  ): IModelCapabilityMatch | null {
    // 文件类型相似性映射
    const similarityMap: Record<string, string[]> = {
      jpg: ['jpeg', 'png', 'bmp', 'webp'],
      jpeg: ['jpg', 'png', 'bmp', 'webp'],
      png: ['jpg', 'jpeg', 'bmp', 'webp'],
      mp4: ['avi', 'mov', 'mkv', 'webm'],
      avi: ['mp4', 'mov', 'mkv', 'wmv'],
      mp3: ['wav', 'flac', 'aac', 'm4a'],
      wav: ['mp3', 'flac', 'aac', 'ogg'],
      txt: ['md', 'rtf', 'log'],
      md: ['txt', 'rtf', 'html'],
      pdf: ['doc', 'docx', 'rtf']
    }

    const similarFormats = similarityMap[fileExtension] || []

    const checkPartial = (
      type: TModelCapabilityType,
      supported: boolean
    ): IModelCapabilityMatch | null => {
      if (!supported) return null
      const typeCategoryMap: Record<TModelCapabilityType, FileCategory> = {
        IMAGE: FileCategory.IMAGE,
        AUDIO: FileCategory.AUDIO,
        VIDEO: FileCategory.VIDEO,
        TEXT: FileCategory.DOCUMENT
      }

      const category = typeCategoryMap[type]
      const formats = category ? getExtensionsByCategory(category) : []
      const hasPartialMatch = similarFormats.some(format => formats.includes('.' + format))

      if (hasPartialMatch) {
        return {
          matches: false,
          capabilityType: type,
          matchScore: 40,
          supportedFormats: formats,
          unsupportedReason: `模型支持相似的${type}文件，但不直接支持 .${fileExtension}`,
          alternatives: [`转换为支持的格式: ${formats.join(', ')}`, '使用基础分析模式']
        }
      }
      return null
    }

    const partials = [
      checkPartial('IMAGE', capabilities.supportsImage),
      checkPartial('AUDIO', capabilities.supportsAudio),
      checkPartial('VIDEO', capabilities.supportsVideo),
      checkPartial('TEXT', capabilities.supportsText)
    ].filter(p => p !== null) as IModelCapabilityMatch[]

    return partials.length > 0 ? partials[0] : null
  }

  /**
   * 执行完整AI分析
   */
  private async performFullAIAnalysis(
    context: IFileAnalysisContext,
    capabilityMatch: IModelCapabilityMatch
  ): Promise<ICapabilityAdaptedResult> {
    const result: AIClassificationResult = {
      fileId: context.fileName || 'unknown',
      timestamp: new Date(),
      category: this.inferCategoryFromCapability(capabilityMatch.capabilityType!),
      confidence: 0.85,
      tags: this.generateTagsFromContext(context, capabilityMatch),
      summary: `AI智能分析: ${context.fileName}`
    }

    return {
      result,
      analysisType: AnalysisType.FULL_AI,
      limitations: [],
      userMessage: `已使用AI模型完整分析（${capabilityMatch.capabilityType}类型）`,
      processingTime: 0,
      requiresConfirmation: false
    }
  }

  /**
   * 执行降级分析
   */
  private async performDegradedAnalysis(
    context: IFileAnalysisContext,
    capabilityMatch: IModelCapabilityMatch
  ): Promise<ICapabilityAdaptedResult> {
    const result: AIClassificationResult = {
      fileId: context.fileName || 'unknown',
      timestamp: new Date(),
      category: this.inferCategoryFromExtension(context.fileExtension),
      confidence: 0.6,
      tags: this.generateBasicTags(context),
      summary: `基础智能分析: ${context.fileName}`
    }

    return {
      result,
      analysisType: AnalysisType.DEGRADED,
      limitations: [capabilityMatch.unsupportedReason || '模型部分支持此文件类型'],
      userMessage: '已进行基础智能分析，建议使用支持该文件类型的模型获得更好效果',
      confidenceNote: '置信度较低，因为模型对此文件类型支持有限',
      processingTime: 0,
      requiresConfirmation: true
    }
  }

  /**
   * 执行仅元数据分析
   */
  private async performMetadataOnlyAnalysis(
    context: IFileAnalysisContext,
    capabilityMatch: IModelCapabilityMatch
  ): Promise<ICapabilityAdaptedResult> {
    const result: AIClassificationResult = {
      fileId: context.fileName || 'unknown',
      timestamp: new Date(),
      category: this.inferCategoryFromExtension(context.fileExtension),
      confidence: 0.4,
      tags: this.generateBasicTags(context),
      summary: `基于文件信息的基础分析: ${context.fileName}`
    }

    return {
      result,
      analysisType: AnalysisType.METADATA_ONLY,
      limitations: [
        capabilityMatch.unsupportedReason || '模型不支持此文件类型',
        '仅基于文件名和元数据进行分析'
      ],
      userMessage: '已进行基础分析（仅基于文件名和元数据），建议使用支持该文件类型的模型',
      confidenceNote: '置信度较低，因为未进行内容分析',
      processingTime: 0,
      requiresConfirmation: true
    }
  }

  /**
   * 从能力类型推断分类
   */
  private inferCategoryFromCapability(capabilityType: TModelCapabilityType): string {
    const categoryMap: Record<TModelCapabilityType, string> = {
      TEXT: '文档',
      IMAGE: '图片',
      AUDIO: '音频',
      VIDEO: '视频'
    }

    return categoryMap[capabilityType] || '未知'
  }

  /**
   * 从扩展名推断分类
   */
  private inferCategoryFromExtension(fileExtension: string): string {
    const category = getFileCategory(fileExtension)
    const categoryMap: Record<string, string> = {
      [FileCategory.DOCUMENT]: '文档',
      [FileCategory.IMAGE]: '图片',
      [FileCategory.VIDEO]: '视频',
      [FileCategory.AUDIO]: '音频',
      [FileCategory.ARCHIVE]: '压缩包',
      [FileCategory.EXECUTABLE]: '程序',
      [FileCategory.EBOOK]: '电子书',
      [FileCategory.CODE]: '源码'
    }

    return categoryMap[category] || '文件'
  }

  /**
   * 从上下文和能力匹配生成标签
   */
  private generateTagsFromContext(
    context: IFileAnalysisContext,
    capabilityMatch: IModelCapabilityMatch
  ): string[] {
    const tags: string[] = []

    // 添加能力类型标签
    if (capabilityMatch.capabilityType) {
      tags.push(capabilityMatch.capabilityType)
    }

    // 添加基础标签
    tags.push(...this.generateBasicTags(context))

    // 添加AI分析标签
    tags.push('AI分析')

    return [...new Set(tags)] // 去重
  }

  /**
   * 生成基础标签
   */
  private generateBasicTags(context: IFileAnalysisContext): string[] {
    const tags: string[] = []
    const fileName = context.fileName.toLowerCase()
    const ext = context.fileExtension.toLowerCase()

    // 添加扩展名标签
    if (ext) {
      tags.push(ext.replace('.', ''))
    }

    // 基于文件名的标签
    if (fileName.includes('screenshot') || fileName.includes('截图')) {
      tags.push('截图')
    }
    if (fileName.includes('backup') || fileName.includes('备份')) {
      tags.push('备份')
    }
    if (fileName.includes('temp') || fileName.includes('临时')) {
      tags.push('临时')
    }
    if (fileName.includes('draft') || fileName.includes('草稿')) {
      tags.push('草稿')
    }
    if (fileName.includes('final') || fileName.includes('最终')) {
      tags.push('最终版')
    }

    // 基于文件大小的标签
    if (context.fileSize > 100 * 1024 * 1024) {
      // 大于100MB
      tags.push('大文件')
    } else if (context.fileSize < 1024) {
      // 小于1KB
      tags.push('小文件')
    }

    return tags
  }

  /**
   * 获取缓存结果
   */
  private getCachedResult(context: IFileAnalysisContext): ICapabilityAdaptedResult | null {
    const cacheKey = this.generateCacheKey(context)
    return this.analysisCache.get(cacheKey) || null
  }

  /**
   * 缓存结果
   */
  private cacheResult(context: IFileAnalysisContext, result: ICapabilityAdaptedResult): void {
    const cacheKey = this.generateCacheKey(context)
    this.analysisCache.set(cacheKey, result)

    // 限制缓存大小
    if (this.analysisCache.size > 1000) {
      const firstKey = this.analysisCache.keys().next().value
      if (firstKey !== undefined) {
        this.analysisCache.delete(firstKey)
      }
    }
  }

  /**
   * 生成缓存键
   */
  private generateCacheKey(context: IFileAnalysisContext): string {
    const aiServiceMode = ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE')
    const modelId =
      aiServiceMode === 'cpu'
        ? 'pocket-cpu'
        : aiServiceMode === 'cloud'
          ? (ConfigOrchestrator.getInstance().getValue<string>(
              'AI_CLOUD_SELECTED_MODEL_ID'
            ) as string)
          : // PRD-0044：本地模型身份真相 = 萤核AI引擎桥接快照
            engineBridgeService.getSnapshot().model || ''

    return `${modelId}_${context.filePath}_${context.fileSize}_${context.modifiedAt?.getTime() || 0}`
  }
}

/**
 * 单例实例
 */
export const modelCapabilityAdapter = new ModelCapabilityAdapter()

export function createModelCapabilityAdapter(): IModelCapabilityAdapter {
  return modelCapabilityAdapter
}
