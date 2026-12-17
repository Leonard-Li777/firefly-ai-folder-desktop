import { AIErrorType, AIServiceStatus } from '@firefly/types'
import type { EngineBridgeSnapshotUI, EngineSetupStateUI } from '../stores/engine-store'
import type { HibernationSnapshot } from '../../electron/runtime-services/hibernation/types'
import type {
  RuntimeSlotFooterPayload,
  RuntimeSlotId
} from '../../electron/runtime-services/engine-bridge/engine-bridge-service/wemm-footer-projection'

/**
 * 本地生成式引擎（firefly-ai-engine）的节能休眠派生状态
 * - none: 正常常驻、未运行过（无释放记录的初始 hibernated）、或异常态
 * - hibernated: 已执行节能休眠释放内存（state === 'hibernated' 且有释放字节证据）或正在排空准备休眠（draining）
 * - waking: 正在从节能休眠中冷启动唤醒（loading）
 */
export type FooterEngineHibernationState = 'none' | 'hibernated' | 'waking'

export const GENERATIVE_ENGINE_HIBERNATION_TARGET_ID = 'firefly-ai-engine'

/**
 * 从休眠快照派生本地生成式引擎（firefly-ai-engine）是否处于真实节能休眠/唤醒态。
 *
 * 注意：ModuleRuntimeStore 对从未启动过的模块默认初始化为 state === 'hibernated' 且无释放记录，
 * 因此仅当 state === 'draining' 或（state === 'hibernated' 且存在 >0 的释放字节证据）时，
 * 才判定为真实节能休眠态，避免误吞首次安装/从未启动时的「生成式引擎未启动」引导。
 */
export function deriveEngineHibernationState(
  snapshot: HibernationSnapshot | null | undefined
): FooterEngineHibernationState {
  if (!snapshot?.modules?.length) return 'none'
  const engineModule = snapshot.modules.find(m => m.id === GENERATIVE_ENGINE_HIBERNATION_TARGET_ID)
  if (!engineModule) return 'none'

  if (engineModule.state === 'loading') {
    return 'waking'
  }
  if (engineModule.state === 'draining') {
    return 'hibernated'
  }
  if (engineModule.state === 'hibernated') {
    const hasReleasedEvidence =
      engineModule.lastReleased !== undefined
        ? engineModule.lastReleased.modelGeneration === engineModule.modelGeneration &&
          engineModule.lastReleased.state === 'available' &&
          engineModule.lastReleased.bytes > 0
        : typeof engineModule.lastReleasedBytes === 'number' && engineModule.lastReleasedBytes > 0
    return hasReleasedEvidence ? 'hibernated' : 'none'
  }
  return 'none'
}

/**
 * 底部状态栏首次安装/配置引导子态
 */
export type FooterGuideVariant = 'none' | 'install_engine' | 'setup_model' | 'engine_offline'

/**
 * 可按子态 24 小时静默的 Footer 上方提示子态
 * - install_engine / setup_model / engine_offline：生成式引擎未就绪引导
 * - gpu_recommendation：高性能显卡模型切换推荐
 */
export type DismissibleFooterNoticeVariant =
  | Exclude<FooterGuideVariant, 'none'>
  | 'gpu_recommendation'

/**
 * 按子态记录的关闭时间戳映射表（毫秒时间戳）
 */
export type EngineGuideDismissMap = Partial<Record<DismissibleFooterNoticeVariant, number>>

/**
 * 生成式引擎引导/模型推荐横幅按子态静默存储键（JSON 对象，记录各子态关闭时间戳）
 */
export const ENGINE_GUIDE_DISMISSED_STORAGE_KEY = 'firefly.footer.engineGuideDismissedAt'

/**
 * 历史永久布尔静默键（引擎就绪自动清零时一并清理残留）
 */
export const LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY = 'firefly.footer.engineGuideDismissed'

/**
 * Footer 上方通栏单子态静默时长：24 小时（与待补文件横幅保持一致）
 */
export const ENGINE_GUIDE_DISMISS_TTL_MS = 24 * 60 * 60 * 1000

const VALID_DISMISSIBLE_VARIANTS: readonly DismissibleFooterNoticeVariant[] = [
  'install_engine',
  'setup_model',
  'engine_offline',
  'gpu_recommendation'
]

/**
 * Footer 上方引擎/AI 状态通栏枚举（严格互斥：同一时刻至多展示 1 条）
 *
 * 所有原 Footer 左下角次级行（错误 / 高性能显卡模型推荐 / 生成式引擎首次引导）
 * 已统一迁至 Footer 上方共用通栏组件（FooterNoticeBanner），确保 Footer 内部严格单行。
 */
export type FooterTopBanner = 'none' | 'error' | 'recommendation' | 'first_run_guide'

/**
 * 从存储安全读取各子态的关闭时间戳映射
 */
export function readEngineGuideDismissMap(
  storage?: Pick<Storage, 'getItem'> | null
): EngineGuideDismissMap {
  const store =
    storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
  if (!store) return {}
  try {
    const raw = store.getItem(ENGINE_GUIDE_DISMISSED_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: EngineGuideDismissMap = {}
    for (const key of VALID_DISMISSIBLE_VARIANTS) {
      const ts = (parsed as Record<string, unknown>)[key]
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        result[key] = ts
      }
    }
    return result
  } catch {
    return {}
  }
}

/**
 * 判断指定提示子态当前是否处于 24 小时静默窗口内
 */
export function isEngineGuideVariantDismissed(
  map: EngineGuideDismissMap | null | undefined,
  variant: FooterGuideVariant | 'gpu_recommendation',
  nowMs: number = Date.now()
): boolean {
  if (!map || variant === 'none') return false
  const dismissedAt = map[variant]
  if (typeof dismissedAt !== 'number' || !Number.isFinite(dismissedAt) || dismissedAt <= 0) {
    return false
  }
  const elapsed = nowMs - dismissedAt
  return elapsed >= 0 && elapsed < ENGINE_GUIDE_DISMISS_TTL_MS
}

/**
 * 记录某个提示子态的关闭时间戳并持久化（仅静默当前子态，不影响其他子态）
 */
export function recordEngineGuideDismiss(
  map: EngineGuideDismissMap,
  variant: DismissibleFooterNoticeVariant,
  nowMs: number = Date.now(),
  storage?: Pick<Storage, 'setItem'> | null
): EngineGuideDismissMap {
  const next: EngineGuideDismissMap = {
    ...map,
    [variant]: nowMs
  }
  const store =
    storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
  if (store) {
    try {
      store.setItem(ENGINE_GUIDE_DISMISSED_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // 忽略本地存储异常，保证当前会话立即收起
    }
  }
  return next
}

/**
 * 局部清除指定子态的静默记录（例如引擎就绪时仅清零引擎引导子态，或切换大模型时仅清零推荐子态）
 */
export function clearEngineGuideDismissVariants(
  map: EngineGuideDismissMap,
  variants: readonly DismissibleFooterNoticeVariant[],
  options?: {
    clearLegacyKey?: boolean
    storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
  }
): EngineGuideDismissMap {
  let changed = false
  const next: EngineGuideDismissMap = { ...map }
  for (const variant of variants) {
    if (variant in next) {
      delete next[variant]
      changed = true
    }
  }
  const store =
    options?.storage !== undefined
      ? options.storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null
  if (store) {
    try {
      if (options?.clearLegacyKey) {
        store.removeItem(LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY)
      }
      if (changed) {
        if (Object.keys(next).length === 0) {
          store.removeItem(ENGINE_GUIDE_DISMISSED_STORAGE_KEY)
        } else {
          store.setItem(ENGINE_GUIDE_DISMISSED_STORAGE_KEY, JSON.stringify(next))
        }
      }
    } catch {
      // 忽略本地存储异常
    }
  }
  return changed ? next : map
}

/**
 * 全量清零所有子态静默记录（并顺带清理历史永久布尔键）
 */
export function clearEngineGuideDismiss(
  storage?: Pick<Storage, 'removeItem'> | null
): EngineGuideDismissMap {
  const store =
    storage !== undefined ? storage : typeof window !== 'undefined' ? window.localStorage : null
  if (store) {
    try {
      store.removeItem(ENGINE_GUIDE_DISMISSED_STORAGE_KEY)
      store.removeItem(LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY)
    } catch {
      // 忽略本地存储异常
    }
  }
  return {}
}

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
  /** 用户是否已手动收起引导（向后兼容直接传布尔值，优先与按子态静默表取并集） */
  engineGuideDismissed?: boolean
  /** 按子态记录的 24 小时静默时间戳表 */
  engineGuideDismissedMap?: EngineGuideDismissMap
  /** 可选当前时间戳（供单测精确控制 24 小时静默边界） */
  nowMs?: number
  /** 桥接快照中的权威配置就绪态（engineSnapshot === null 首次探活中时为 null） */
  setupState: EngineSetupStateUI | null
  /** 本地生成式引擎是否处于真实节能休眠态（已释放内存休眠或排空休眠中） */
  isEngineHibernated?: boolean
  /** 本地生成式引擎是否正在从节能休眠中冷启动唤醒 */
  isEngineWaking?: boolean
}

export interface FooterEnginePresentation {
  /** 是否处于首次探活等待窗口（本地高级 AI 模式且 setupState === null） */
  isProbing: boolean
  /** 首次安装/配置引导子态 */
  guideVariant: FooterGuideVariant
  /** 当前激活的引导子态是否正处于静默状态（供 Footer 主行弱化文字配色） */
  isCurrentGuideDismissed: boolean
  /** 高性能显卡模型推荐当前是否处于 24h 静默状态 */
  isRecommendationDismissed: boolean
  /** Footer 上方严格互斥的引擎/AI 通栏类型（error > recommendation > first_run_guide > none） */
  topBanner: FooterTopBanner
  /** 是否允许展示报错通栏（等价于 topBanner === 'error'） */
  showAiError: boolean
  /** Footer 左下角主行节能休眠/唤醒覆盖态（已与 showAiError / guideVariant 严格互斥） */
  hibernationDisplay: FooterEngineHibernationState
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
      isCurrentGuideDismissed: false,
      isRecommendationDismissed: false,
      topBanner: 'none',
      showAiError: false,
      hibernationDisplay: input.isEngineWaking ? 'waking' : 'none'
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

  // 3. 计算真实故障展示（提前计算，确保存在未抑制的真实故障时不被 engine_offline 引导子态覆写左下角报错文案）
  const hasRawError = input.isCpuMode
    ? input.hasCpuError
    : (input.serviceStatus === AIServiceStatus.ERROR ||
        input.hasStoreError ||
        (isLocalAdvancedMode && input.engineReportedError)) &&
      !(input.currentAiServiceMode !== 'cloud' && input.isCloudApiKeyError)

  const showAiError = hasRawError && !suppressError

  // 4. 计算本地首次安装/配置引导子态（过渡/分析态隐藏引导，保留主进度反馈；存在真实故障时不进入 engine_offline）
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
    } else if (
      !showAiError &&
      (input.setupState === 'offline' ||
        (input.setupState === 'ready' && input.effectiveStatus === AIServiceStatus.STOPPED)) &&
      !input.isEngineHibernated &&
      !input.isEngineWaking
    ) {
      guideVariant = 'engine_offline'
    }
  }

  // 5. 按子态判定当前引导与高性能显卡推荐是否处于 24h 静默期
  const isCurrentGuideDismissed =
    guideVariant !== 'none' &&
    (Boolean(input.engineGuideDismissed) ||
      isEngineGuideVariantDismissed(input.engineGuideDismissedMap, guideVariant, input.nowMs))

  const isRecommendationDismissed =
    input.showRecommendation &&
    isEngineGuideVariantDismissed(input.engineGuideDismissedMap, 'gpu_recommendation', input.nowMs)

  // 6. Footer 上方引擎/AI 通栏单槽位严格互斥优先级：error > recommendation > first_run_guide > none
  let topBanner: FooterTopBanner = 'none'
  if (showAiError) {
    topBanner = 'error'
  } else if (input.showRecommendation && !isRecommendationDismissed) {
    topBanner = 'recommendation'
  } else if (guideVariant !== 'none' && !isCurrentGuideDismissed) {
    topBanner = 'first_run_guide'
  }

  // 7. Footer 左下角主行节能休眠/唤醒态覆盖（严格互斥：真实报错 / 首次引导优先于休眠展示）
  let hibernationDisplay: FooterEngineHibernationState = 'none'
  if (isLocalAdvancedMode && !showAiError && guideVariant === 'none') {
    if (
      input.isEngineWaking &&
      (input.effectiveStatus === AIServiceStatus.STOPPED ||
        input.effectiveStatus === AIServiceStatus.INITIALIZING)
    ) {
      hibernationDisplay = 'waking'
    } else if (input.isEngineHibernated && input.effectiveStatus === AIServiceStatus.STOPPED) {
      hibernationDisplay = 'hibernated'
    }
  }

  return {
    isProbing: false,
    guideVariant,
    isCurrentGuideDismissed,
    isRecommendationDismissed,
    topBanner,
    showAiError,
    hibernationDisplay
  }
}

/** 影音增强错误态在 Footer 停留的本机观测 TTL：15 秒 */
export const WEMM_FOOTER_ERROR_TTL_MS = 15_000

export interface FooterRuntimeSlotErrorObservation {
  errorSeq: number
  observedAtMs: number
}

export interface FooterRuntimeSlotInput {
  payload: RuntimeSlotFooterPayload | null
  lastConsumedErrorSeq: number
  lastLlmInteractionAtMs: number
  errorObservedBySlot: Partial<Record<RuntimeSlotId, FooterRuntimeSlotErrorObservation>>
}

export type FooterActiveSlotOverlayState =
  | 'swapping'
  | 'cooling_down'
  | 'starting'
  | 'serving'
  | 'error'

export type FooterActiveSlotSelection =
  | {
      kind: 'passthrough'
      enginePresentation: FooterEnginePresentation
    }
  | {
      kind: 'wemm_overlay'
      state: FooterActiveSlotOverlayState
      slotId: RuntimeSlotId | null
      swappingTo: RuntimeSlotId | null
      cooldownRemainingSec: number
      errorSeq?: number
      enginePresentation: FooterEnginePresentation
    }

function isWemmSlot(slot: RuntimeSlotId | undefined | null): slot is 'wemm_embed' | 'wemm_video' {
  return slot === 'wemm_embed' || slot === 'wemm_video'
}

/**
 * 纯函数：裁决 Footer 左侧主状态栏是否应显示影音增强热切换覆盖层，或 100% 透传既有 LLM 状态。
 *
 * 确定性优先级 (Spec v1.11.1 §2.3 / Ticket 06)：
 * 1. `swapping` / `cooling_down` / `starting`（`starting` 仅限活动影音增强槽位，绝不覆盖前台 LLM serving）
 * 2. `serving`（影音增强槽位服务中）
 * 3. `error`（本机观测 15s TTL 内、errorSeq 未被消费、且未发生更新的 LLM 交互）
 * 4. `idle`（`kind: 'passthrough'`，100% 原样透传 enginePresentation，含 hibernationDisplay 与 topBanner）
 */
export function selectActiveFooterSlot(
  enginePresentation: FooterEnginePresentation,
  runtimeSlots: FooterRuntimeSlotInput | null | undefined,
  nowMs: number = Date.now()
): FooterActiveSlotSelection {
  const payload = runtimeSlots?.payload
  if (!payload) {
    return { kind: 'passthrough', enginePresentation }
  }

  // 1a. 显式热切换（含 LLM 抢占过渡 swappingTo='llm'）
  if (payload.phase === 'swapping') {
    const slotId = isWemmSlot(payload.swappingTo)
      ? payload.swappingTo
      : isWemmSlot(payload.slot)
        ? payload.slot
        : null
    return {
      kind: 'wemm_overlay',
      state: 'swapping',
      slotId,
      swappingTo: payload.swappingTo ?? null,
      cooldownRemainingSec: 0,
      enginePresentation
    }
  }

  // 1b. 显存释放冷却态
  if (payload.phase === 'cooling_down') {
    const cooldownSec =
      typeof payload.etaMs === 'number' && Number.isFinite(payload.etaMs) && payload.etaMs > 0
        ? Math.ceil(payload.etaMs / 1000)
        : 0
    return {
      kind: 'wemm_overlay',
      state: 'cooling_down',
      slotId: isWemmSlot(payload.slot) ? payload.slot : null,
      swappingTo: payload.swappingTo ?? null,
      cooldownRemainingSec: cooldownSec,
      enginePresentation
    }
  }

  // 1c. starting：仅限活动影音增强槽位（wemm_embed / wemm_video），绝不覆盖前台 LLM
  if (payload.phase === 'starting' && isWemmSlot(payload.slot)) {
    return {
      kind: 'wemm_overlay',
      state: 'starting',
      slotId: payload.slot,
      swappingTo: payload.swappingTo ?? null,
      cooldownRemainingSec: 0,
      enginePresentation
    }
  }

  // 2. serving（影音增强运行中；LLM serving 透传）
  if (payload.phase === 'serving' && isWemmSlot(payload.slot)) {
    return {
      kind: 'wemm_overlay',
      state: 'serving',
      slotId: payload.slot,
      swappingTo: null,
      cooldownRemainingSec: 0,
      enginePresentation
    }
  }

  // 3. error（本机观测 15s TTL 内 + 未消费 errorSeq + 未发生更新的 LLM 交互）
  if (
    payload.phase === 'error' &&
    typeof payload.errorSeq === 'number' &&
    payload.errorSeq > 0 &&
    payload.errorSeq > runtimeSlots.lastConsumedErrorSeq
  ) {
    const obs = runtimeSlots.errorObservedBySlot[payload.slot]
    if (
      obs &&
      obs.errorSeq === payload.errorSeq &&
      !(runtimeSlots.lastLlmInteractionAtMs > obs.observedAtMs)
    ) {
      const elapsed = nowMs - obs.observedAtMs
      if (elapsed >= 0 && elapsed < WEMM_FOOTER_ERROR_TTL_MS) {
        return {
          kind: 'wemm_overlay',
          state: 'error',
          slotId: payload.slot,
          swappingTo: null,
          cooldownRemainingSec: 0,
          errorSeq: payload.errorSeq,
          enginePresentation
        }
      }
    }
  }

  // 4. idle 或非影音增强槽位：100% 透传既有 LLM 状态
  return { kind: 'passthrough', enginePresentation }
}
