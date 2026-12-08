import { AIErrorType, AIServiceStatus } from '@firefly/types'
import type { EngineBridgeSnapshotUI, EngineSetupStateUI } from '../stores/engine-store'

/**
 * 底部状态栏首次安装/配置引导子态
 */
export type FooterGuideVariant = 'none' | 'install_engine' | 'setup_model' | 'engine_offline'

/**
 * 底部状态栏次级提示单槽位枚举（严格互斥：同一时刻至多展示 1 条）
 */
export type FooterSecondaryBanner = 'none' | 'error' | 'recommendation' | 'first_run_guide'

/**
 * 初始化缺失类错误码集合（纯强类型枚举，严禁自然语言字符串比对）
 */
const SETUP_MISSING_ERROR_CODES = new Set<string>([
  AIErrorType.MODEL_NOT_FOUND,
  AIErrorType.ENGINE_NOT_FOUND
])

/**
 * 过渡/分析状态集合：此期间隐藏引导条与 CTA，但不解除对初始化缺失类错误的抑制
 */
const TRANSITION_OR_ACTIVE_STATUSES = new Set<AIServiceStatus>([
  AIServiceStatus.PROCESSING,
  AIServiceStatus.INITIALIZING,
  AIServiceStatus.LOADING,
  AIServiceStatus.RESTARTING
])

export interface FooterEngineStateInput {
  /** 当前生效模式：'local' | 'cloud' | 'cpu' | 'disabled' | 'none' */
  currentAiServiceMode: string
  /** 是否开启高级 AI 引擎 */
  isAdvancedAiEnabled: boolean
  /** 是否 CPU 轻量模式 */
  isCpuMode: boolean
  /** 综合推导后的有效状态 */
  effectiveStatus: AIServiceStatus
  /** model-store 原始服务状态 */
  serviceStatus: AIServiceStatus
  /** 归一化后的强类型错误码（error?.code || lastError?.code || engineSnapshot?.lastErrorCode || null） */
  effectiveErrorCode: string | null
  /** ai-service-store 是否存在错误对象 */
  hasStoreError: boolean
  /** 引擎快照是否自报 raw.status === 'error'（仅 connected === true 时有效） */
  engineReportedError: boolean
  /** 是否判定为云端 API Key 错误 */
  isCloudApiKeyError: boolean
  /** CPU 模式下是否存在真实不可用错误 */
  hasCpuError: boolean
  /** 高显存模型推荐是否处于展示窗口 */
  showRecommendation: boolean
  /** 用户是否已点击「知道了」收起引导 */
  engineGuideDismissed: boolean
  /** 桥接快照中的权威配置就绪态（engineSnapshot === null 首次探活中时为 null） */
  setupState: EngineSetupStateUI | null
}

export interface FooterEnginePresentation {
  /** 是否处于首次探活等待窗口（本地高级 AI 模式且 setupState === null） */
  isProbing: boolean
  /** 首次安装/配置引导子态 */
  guideVariant: FooterGuideVariant
  /** 是否在主行右侧显示「立即安装 / 立即启用」+「知道了」操作按钮（已与 showAiError 互斥） */
  showEnableEngineCta: boolean
  /** 严格互斥的次级提示槽位（同一时刻至多展示 1 条） */
  secondaryBanner: FooterSecondaryBanner
  /** 是否允许展示红色错误行（等价于 secondaryBanner === 'error'） */
  showAiError: boolean
}

/**
 * 从桥接快照推导权威配置就绪态（向后兼容未带 setupState 字段的旧快照）
 */
export function deriveEngineSetupState(
  snapshot: EngineBridgeSnapshotUI | null | undefined
): EngineSetupStateUI | null {
  if (!snapshot) return null
  if (snapshot.setupState) return snapshot.setupState
  if (snapshot.available === false) return 'needs_binary'
  if (!snapshot.connected) return 'offline'
  if (snapshot.hasInstalledEngines === false) return 'needs_backend'
  if (snapshot.modelCount === 0) return 'needs_model'
  return 'ready'
}

/**
 * 判断本地生成式引擎（萤核AI引擎）当前是否明确不可用（未安装/未装后端/未安装模型/离线/报错）。
 *
 * 注意：当 snapshot 为 null/undefined（首次探活未返回或测试未注入）时返回 false，
 * 避免在尚未拿到桥接快照前误拦截。
 */
export function isLocalGenerativeEngineUnavailable(
  snapshot: EngineBridgeSnapshotUI | null | undefined,
  effectiveErrorCode?: string | null
): boolean {
  const setupState = deriveEngineSetupState(snapshot)
  if (!snapshot || setupState === null) return false

  if (
    setupState === 'needs_binary' ||
    setupState === 'needs_backend' ||
    setupState === 'needs_model' ||
    setupState === 'offline'
  ) {
    return true
  }

  const rawStatus = snapshot.raw?.status
  if (rawStatus === 'error') {
    return true
  }

  const isServiceActive =
    rawStatus === 'ready' || rawStatus === 'processing' || rawStatus === 'model_loading'
  const errCode = effectiveErrorCode ?? snapshot.lastErrorCode ?? null
  if (!isServiceActive && errCode !== null && SETUP_MISSING_ERROR_CODES.has(errCode)) {
    return true
  }

  return false
}

/**
 * 纯函数：统一裁决 Footer 左侧生成式引擎主状态覆盖、CTA 与次级提示单槽位。
 *
 * 设计红线：
 * 1. 纯结构化枚举裁决，严禁调用 t() 或进行中文自然语言子串比对；
 * 2. 「隐藏引导条（分析/过渡态）」与「抑制初始化缺失类错误（suppressError）」完全解耦，
 *    避免内置 Omni 分析文件期间红字报错回弹；
 * 3. 次级提示区返回唯一枚举值，从类型层面消除多行堆叠。
 */
export function resolveFooterEnginePresentation(
  input: FooterEngineStateInput
): FooterEnginePresentation {
  const isLocalAdvancedMode =
    input.currentAiServiceMode === 'local' && input.isAdvancedAiEnabled && !input.isCpuMode

  // 1. 本地高级 AI 模式首次探活未返回：静默等待，防止闪现 model-store 残留 ERROR
  if (isLocalAdvancedMode && input.setupState === null) {
    return {
      isProbing: true,
      guideVariant: 'none',
      showEnableEngineCta: false,
      secondaryBanner: 'none',
      showAiError: false
    }
  }

  const isSetupMissingError =
    input.effectiveErrorCode !== null && SETUP_MISSING_ERROR_CODES.has(input.effectiveErrorCode)

  // 2. 独立计算初始化缺失类错误抑制（不受 PROCESSING/LOADING 等过渡态解除）
  let suppressError = false
  if (isLocalAdvancedMode && input.setupState !== null) {
    if (
      input.setupState === 'needs_binary' ||
      input.setupState === 'needs_backend' ||
      input.setupState === 'needs_model'
    ) {
      suppressError = true
    } else if (input.setupState === 'offline') {
      suppressError = input.effectiveErrorCode === null || isSetupMissingError
    } else if (
      input.setupState === 'ready' &&
      input.effectiveStatus !== AIServiceStatus.IDLE &&
      isSetupMissingError
    ) {
      // 建连瞬间异步列表尚未返回时的双保险抑制
      suppressError = true
    }
  }

  // 3. 计算本地首次安装/配置引导子态（过渡/分析态隐藏引导，保留主进度反馈）
  let guideVariant: FooterGuideVariant = 'none'
  if (
    isLocalAdvancedMode &&
    input.setupState !== null &&
    !TRANSITION_OR_ACTIVE_STATUSES.has(input.effectiveStatus)
  ) {
    if (input.setupState === 'needs_binary') {
      guideVariant = 'install_engine'
    } else if (
      input.setupState === 'needs_backend' ||
      input.setupState === 'needs_model' ||
      (input.setupState === 'ready' &&
        input.effectiveStatus !== AIServiceStatus.IDLE &&
        isSetupMissingError)
    ) {
      guideVariant = 'setup_model'
    } else if (input.setupState === 'offline') {
      guideVariant = 'engine_offline'
    }
  }

  // 4. 计算真实故障展示（已配置态涵盖 engineReportedError，避免 raw.status === 'error' 静默丢失）
  const hasRawError = input.isCpuMode
    ? input.hasCpuError
    : (input.serviceStatus === AIServiceStatus.ERROR ||
        input.hasStoreError ||
        (isLocalAdvancedMode && input.engineReportedError)) &&
      !(input.currentAiServiceMode !== 'cloud' && input.isCloudApiKeyError)

  const showAiError = hasRawError && !suppressError

  // 5. CTA 严格与 showAiError 互斥（如 offline + 显卡驱动错误时仅展示故障，不叠加立即启用）
  const showEnableEngineCta = guideVariant !== 'none' && !input.engineGuideDismissed && !showAiError

  // 6. 次级提示单槽位严格互斥优先级：error > recommendation > first_run_guide > none
  let secondaryBanner: FooterSecondaryBanner = 'none'
  if (showAiError) {
    secondaryBanner = 'error'
  } else if (input.showRecommendation) {
    secondaryBanner = 'recommendation'
  } else if (guideVariant !== 'none' && !input.engineGuideDismissed) {
    secondaryBanner = 'first_run_guide'
  }

  return {
    isProbing: false,
    guideVariant,
    showEnableEngineCta,
    secondaryBanner,
    showAiError
  }
}
