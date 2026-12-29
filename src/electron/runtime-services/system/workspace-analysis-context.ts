import {
  LogCategory,
  logger,
  resolveEffectiveAIConfig,
  type EffectiveWorkspaceAIConfigResult as SharedEffectiveWorkspaceAIConfigResult,
  type WorkspaceRuntimeContext
} from '@firefly/shared'
import { DEFAULT_UNBOUND_AI_CONFIG } from '@firefly/types'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { databaseService } from '../database/database-service'
import {
  getWorkspaceRuntimeContextEpoch,
  workspaceRuntimeContextService
} from './workspace-runtime-context-service'
import type { AnalysisMode } from '../../config/analysis-mode'
import { getEditionPolicy } from '../../../shared/edition'

/**
 * 主进程工作区运行时有效配置契约：
 * 直接基于 `@firefly/shared` 权威 `resolveEffectiveAIConfig()` 输出，
 * 并附带 `videoFrameQuotaMax` / `enableVideoVisualAnalysis` 兼容别名供既有 `file-processor` 无缝消费。
 */
export interface EffectiveWorkspaceAIConfigResult extends SharedEffectiveWorkspaceAIConfigResult {
  effectiveParams: SharedEffectiveWorkspaceAIConfigResult['effectiveParams'] & {
    analysisMode: AnalysisMode
    /** 与 `videoQuotaMax` 同源，兼容既有 `file-processor` 读取 */
    videoFrameQuotaMax: number
    /** 与 `capabilities.videoVisualAnalysisEnabled` 同源，兼容既有 `file-processor` 读取 */
    enableVideoVisualAnalysis: boolean
  }
}

/** 单文件 / 多切片共享的锁定快照（OBS-02）：贯穿 Stage 1~4 与全部 0~k 切片，杜绝途中配置漂移。 */
export interface WorkspaceAnalysisContext {
  workspaceId: number | null
  policyVersion: number
  contextEpoch: number
  effectiveConfig: EffectiveWorkspaceAIConfigResult
  capabilityFingerprint: string
}

/** 无工作区配置时的回退构造（仅在无 ready 工作区时尊重全局 REUSE_BASIC_ANALYSIS_DATA 兼容单测与无区场景） */
function buildUnboundFallbackInput() {
  const reuse = ConfigOrchestrator.getInstance().getValue<boolean>('REUSE_BASIC_ANALYSIS_DATA')
  return {
    baseAIConfig: {
      ...DEFAULT_UNBOUND_AI_CONFIG,
      ...(typeof reuse === 'boolean' ? { reuseBasicAnalysisData: reuse } : {})
    }
  }
}

/**
 * 萤核千寻（search_free）无工作流绑定与目录级插件开关入口：
 * 在不覆写显式 `false` 的前提下，默认启用内置敏感内容识别插件（perception_nsfw），
 * 使其在插件激活后可正常输出一级敏感类标签。
 */
function withSearchFreeDefaultPlugins<T extends { pluginOverrides?: Record<string, boolean> }>(
  configInput: T
): T {
  if (!getEditionPolicy().isSearchFree) return configInput
  const overrides = configInput.pluginOverrides ?? {}
  const nextOverrides = { ...overrides }
  let changed = false
  if (typeof nextOverrides.perception_nsfw !== 'boolean') {
    nextOverrides.perception_nsfw = true
    changed = true
  }
  if (typeof nextOverrides.decision_model_cpu_onnx !== 'boolean') {
    nextOverrides.decision_model_cpu_onnx = true
    changed = true
  }
  if (!changed) return configInput
  return {
    ...configInput,
    pluginOverrides: nextOverrides
  }
}

/**
 * 解析指定目录/文件路径所属工作区的最小单元识别有效配置：
 * - 工作目录用户覆盖 > 绑定工作流默认 > 全局系统设置（ENABLE_UNIT_RECOGNITION / UNIT_RECOGNITION_PROMPT）
 * - 无工作区上下文时安全回退全局系统设置
 */
export async function resolveUnitRecognitionConfigForPath(
  targetPath: string,
  explicitWorkspaceId?: number | null
): Promise<{ enableUnitRecognition: boolean; unitRecognitionPrompt: string }> {
  let workspaceId: number | null = explicitWorkspaceId ?? null
  if (workspaceId == null) {
    try {
      const rootWs = await databaseService.findRootWorkspaceDirectory(targetPath)
      if (rootWs?.id != null) {
        workspaceId = rootWs.id
      }
    } catch (error) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        '[WorkspaceAnalysisContext] 查找最小单元所属工作区失败，回退全局配置:',
        error
      )
    }
  }
  const effective = await resolveWorkspaceEffectiveConfig(workspaceId)
  return {
    enableUnitRecognition: Boolean(effective.effectiveParams.enableUnitRecognition),
    unitRecognitionPrompt: (effective.effectiveParams.unitRecognitionPrompt ?? '').trim()
  }
}

/**
 * 基于工作区 `WorkspaceConfigReady` 与主进程权威 `WorkspaceRuntimeContext`
 * 调用 `@firefly/shared::resolveEffectiveAIConfig()` 实时计算生效配置。
 * `hasInstalledAiEngine` 若由调用方显式传入 `false`，覆盖 `isGenerativeAiEnabled = false`
 * 确保 `simple` 降级时 `skip5wSynthesis === false`（保留 CPU 5W 机械命名）。
 */
export async function resolveWorkspaceEffectiveConfig(
  workspaceId: number | null,
  hasInstalledAiEngine?: boolean | null
): Promise<EffectiveWorkspaceAIConfigResult> {
  let readyConfig = null
  if (workspaceId !== null && workspaceId !== undefined) {
    try {
      const cfg = await databaseService.getWorkspaceConfig(workspaceId)
      if (cfg && cfg.status === 'ready') {
        readyConfig = cfg
      }
    } catch (error) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        '[WorkspaceAnalysisContext] 工作区配置读取失败，按未绑定系统默认基线解析:',
        error
      )
    }
  }

  const baseRuntime: WorkspaceRuntimeContext = workspaceRuntimeContextService.getRuntimeContext()
  // 仅当调用方显式确认未安装引擎（false）时向下收敛为禁用；
  // 已安装（true）绝不能反手把用户/网关关闭的 isGenerativeAiEnabled=false 强行覆写为 true，
  // 否则禁用态下仍下发 skip_5w_synthesis=true 并在 Stage 3 触发 host_start_failed 夹心真空。
  const runtimeContext: WorkspaceRuntimeContext =
    !getEditionPolicy().hasCapability('generative_llm') || hasInstalledAiEngine === false
      ? { ...baseRuntime, isGenerativeAiEnabled: false }
      : baseRuntime

  const resolved = resolveEffectiveAIConfig(
    withSearchFreeDefaultPlugins(readyConfig ?? buildUnboundFallbackInput()),
    runtimeContext
  )
  return {
    ...resolved,
    effectiveParams: {
      ...resolved.effectiveParams,
      analysisMode: resolved.effectiveParams.analysisMode as AnalysisMode,
      videoFrameQuotaMax: resolved.capabilities.videoVisualAnalysisEnabled
        ? resolved.effectiveParams.videoQuotaMax
        : 0,
      enableVideoVisualAnalysis: resolved.capabilities.videoVisualAnalysisEnabled
    }
  }
}

/**
 * 从已解析的有效配置与全局 embedding 档位纯计算工作区能力指纹（无副作用单源）。
 * 聚合 9 个能力相关字段，不含 userTier / hardwareInfo / globalEnableUnitRecognition 等无关字段。
 */
export function computeCapabilityFingerprintFromResolved(
  effectiveConfig: EffectiveWorkspaceAIConfigResult,
  globalEmbeddingProfile?: WorkspaceRuntimeContext['globalEmbeddingProfile']
): string {
  const ep = effectiveConfig.effectiveParams
  const resolvedProfile =
    globalEmbeddingProfile ??
    workspaceRuntimeContextService.getRuntimeContext().globalEmbeddingProfile
  return [
    ep.analysisMode,
    ep.ocrModelSize,
    ep.enableImageOcr,
    ep.enableOfficeCover,
    ep.videoAsrDurationSec,
    ep.audioAnalysisDurationSec,
    effectiveConfig.capabilities.asrEffectivelyEnabled,
    effectiveConfig.capabilities.videoVisualAnalysisEnabled,
    resolvedProfile
  ].join('|')
}

/**
 * 持久化进 `analysis_stats.attempted_empty.visualEmptyFp` 的收窄视觉子集指纹（带版本前缀 `v1:`），
 * 仅随视觉能力变化翻转，避免调整 OCR/音频时长等无关配置引发全库视觉空标误复活。
 */
export function computeVisualCapabilityFingerprint(
  effectiveConfig: EffectiveWorkspaceAIConfigResult,
  globalEmbeddingProfile?: WorkspaceRuntimeContext['globalEmbeddingProfile']
): string {
  const ep = effectiveConfig.effectiveParams
  const resolvedProfile =
    globalEmbeddingProfile ??
    workspaceRuntimeContextService.getRuntimeContext().globalEmbeddingProfile
  return `v1:${ep.analysisMode}|${effectiveConfig.capabilities.videoVisualAnalysisEnabled}|${resolvedProfile}`
}

/**
 * 无副作用纯函数：计算指定工作区当前的能力指纹。
 * 配置解析失败时返回 `undefined`（调用方不得据此触发冷却表懒失效，防误清）。
 */
export async function computeCapabilityFingerprint(
  workspaceId: number | null,
  hasInstalledAiEngine?: boolean | null
): Promise<string | undefined> {
  try {
    const effectiveConfig = await resolveWorkspaceEffectiveConfig(workspaceId, hasInstalledAiEngine)
    const runtimeContext = workspaceRuntimeContextService.getRuntimeContext()
    return computeCapabilityFingerprintFromResolved(
      effectiveConfig,
      runtimeContext.globalEmbeddingProfile
    )
  } catch (error) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[WorkspaceAnalysisContext] 计算工作区 ${workspaceId} 能力指纹失败:`,
      error
    )
    return undefined
  }
}

/** 在文件入口单次锁定工作区分析上下文（OBS-02）：消费已同步升级 `presetVersion: 2` 的最新 `policyVersion`。 */
export async function lockWorkspaceAnalysisContext(
  workspaceId: number | null,
  hasInstalledAiEngine?: boolean | null
): Promise<WorkspaceAnalysisContext> {
  let readyConfig = null
  let policyVersion = 0
  if (workspaceId !== null && workspaceId !== undefined) {
    try {
      const cfg = await databaseService.getWorkspaceConfig(workspaceId)
      if (cfg && cfg.status === 'ready') {
        readyConfig = cfg
        policyVersion = cfg.policyVersion
      }
    } catch (error) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        '[WorkspaceAnalysisContext] 锁定快照读取工作区配置失败:',
        error
      )
    }
  }

  const baseRuntime: WorkspaceRuntimeContext = workspaceRuntimeContextService.getRuntimeContext()
  // 仅当调用方显式确认未安装引擎（false）时向下收敛为禁用；
  // 已安装（true）绝不能反手把用户/网关关闭的 isGenerativeAiEnabled=false 强行覆写为 true，
  // 否则禁用态下仍下发 skip_5w_synthesis=true 并在 Stage 3 触发 host_start_failed 夹心真空。
  const runtimeContext: WorkspaceRuntimeContext =
    !getEditionPolicy().hasCapability('generative_llm') || hasInstalledAiEngine === false
      ? { ...baseRuntime, isGenerativeAiEnabled: false }
      : baseRuntime

  const resolved = resolveEffectiveAIConfig(
    withSearchFreeDefaultPlugins(readyConfig ?? buildUnboundFallbackInput()),
    runtimeContext
  )
  const effectiveConfig: EffectiveWorkspaceAIConfigResult = {
    ...resolved,
    effectiveParams: {
      ...resolved.effectiveParams,
      analysisMode: resolved.effectiveParams.analysisMode as AnalysisMode,
      videoFrameQuotaMax: resolved.capabilities.videoVisualAnalysisEnabled
        ? resolved.effectiveParams.videoQuotaMax
        : 0,
      enableVideoVisualAnalysis: resolved.capabilities.videoVisualAnalysisEnabled
    }
  }

  const capabilityFingerprint = computeCapabilityFingerprintFromResolved(
    effectiveConfig,
    runtimeContext.globalEmbeddingProfile
  )

  return {
    workspaceId,
    policyVersion,
    contextEpoch: getWorkspaceRuntimeContextEpoch(),
    effectiveConfig,
    capabilityFingerprint
  }
}
