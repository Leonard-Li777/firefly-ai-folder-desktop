import {
  AIServiceStatus,
  HardwareInfo,
  SettingsCategory,
  parseWorkspaceConfig
} from '@firefly/types'
import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react'
import { FooterOffloadHintBadge } from './FooterOffloadHintBadge'

import { MaterialIcon } from '@/renderer/lib/utils'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { useAppRegion } from '@/renderer/lib/app-region'
import { useAIServiceError, useAIServiceStatus } from '@/renderer/stores/ai-service-store'
import { useAnalysisQueueStore } from '@/renderer/stores/analysis-queue-store'
import { useConfigStore } from '@/renderer/stores/config-store'
import { useShallow } from 'zustand/react/shallow'
import { useModelStore } from '@/renderer/stores/model-store'
import { useEngineStore, type EngineSetupStateUI } from '@/renderer/stores/engine-store'
import { useWemmRuntimeStore } from '@/renderer/stores/wemm-runtime-store'
import { useHibernationStore } from '@/renderer/stores/hibernation-store'
import { getEditionPolicy } from '../../../shared/edition/index'
import {
  clearEngineGuideDismissVariants,
  deriveEngineHibernationState,
  deriveEngineSetupState,
  ENGINE_GUIDE_DISMISS_TTL_MS,
  isLocalGenerativeEngineUnavailable,
  LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY,
  readEngineGuideDismissMap,
  recordEngineGuideDismiss,
  resolveFooterEnginePresentation,
  selectActiveFooterSlot,
  WEMM_FOOTER_ERROR_TTL_MS,
  type EngineGuideDismissMap,
  type FooterActiveSlotSelection
} from '@/renderer/lib/footer-engine-state'
import { formatBackendLabel } from '@/renderer/lib/engine-status-badge'
import { handleDeferredIpcSetupError } from '@/renderer/lib/deferred-ipc-error'
import { useSettingsStore } from '@/renderer/stores/settings-store'
import { useVirtualDirectoryStore } from '@/renderer/stores/virtual-directory-store'
import { useWorkspaceRuntimeContext } from '@/renderer/stores/workspace-runtime-context-store'
import { useLlmGatewaySnapshot } from '@/renderer/hooks/useLlmGatewaySnapshot'
import { EnvRecoveryBanner } from './EnvRecoveryBanner'
import { FooterNoticeBanner } from './FooterNoticeBanner'
import { useSearchStore } from '../../stores/search-store'
import { ErrorNormalizer } from '@firefly/shared'
import { EnergyTransparencyBadge } from '@/renderer/components/common/EnergyTransparencyBadge'
import { FooterConfigTicker } from '@/renderer/components/common/FooterConfigTicker'
import { FooterPendingBackfillTicker } from '@/renderer/components/common/FooterPendingBackfillTicker'
import { FooterWemmServiceTicker } from '@/renderer/components/common/FooterWemmServiceTicker'
import { FooterUpdateStatus } from '@/renderer/components/common/FooterUpdateStatus'
import { selectNextVersionInfo } from '@/shared/types/update-state'
import { FooterPluginInstallStatus } from '@/renderer/components/common/FooterPluginInstallStatus'
import {
  FooterQueueStatusButton,
  type FooterAvEnhanceProgress
} from '@/renderer/components/common/FooterQueueStatusButton'
import { AboutDialog } from '@/renderer/components/settings/about-dialog'
import { pickFriendlyErrorText } from './footer-display-helpers'

/**
 * 应用底部状态栏组件
 */
export function Footer() {
  const regionState = useAppRegion()
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [isAboutOpen, setIsAboutOpen] = useState(false)
  // R-20：整店订阅改稳定细粒度 selector，无关 store 字段更新不再触发状态栏重渲染
  const modelName = useModelStore(s => s.modelName)
  const serviceStatus = useModelStore(s => s.serviceStatus)
  const modelMode = useModelStore(s => s.modelMode)
  const lastError = useModelStore(s => s.lastError)
  const provider = useModelStore(s => s.provider)
  const vramRequiredGB = useModelStore(s => s.vramRequiredGB)
  const totalSizeBytes = useModelStore(s => s.totalSizeBytes)
  const backend = useModelStore(s => s.backend)
  const { error, openErrorDialog } = useAIServiceError()
  const toggleQueue = useAnalysisQueueStore(s => s.toggleQueue)
  const isPaused = useAnalysisQueueStore(s => s.snapshot?.status === 'paused')
  const isQueueRunning = useAnalysisQueueStore(s => s.snapshot?.status === 'running')
  const lifecyclePhase = useAnalysisQueueStore(s => s.snapshot?.lifecyclePhase)
  const warmupHintCode = useAnalysisQueueStore(s => s.snapshot?.warmupHintCode)
  const analyzing = useAnalysisQueueStore(
    useShallow(s => {
      // 队列已暂停时不得再从 items 中兜底捞取残留的 analyzing 项，防止 Footer 卡在分析中进度条
      if (s.snapshot?.status === 'paused') return null
      const currentItem = s.snapshot?.currentAnalyzingItem
      const item =
        (currentItem && currentItem.status === 'analyzing' ? currentItem : null) ||
        s.snapshot?.items?.find(i => i.status === 'analyzing')
      if (!item) return null
      return {
        id: item.id,
        progress: item.progress,
        name: item.name,
        workspaceId: item.workspaceId,
        stage: item.analysisStage ?? (item.analysisStats as any)?.analysis_stage ?? 0,
        // 暴露切片进度明细，供 Footer 在 stage2 内部随切片平滑推进
        videoCompletedSlices: (item.analysisStats as any)?.video_completed_slices as
          | number
          | undefined,
        videoTotalSlices: (item.analysisStats as any)?.video_total_slices as number | undefined
      }
    })
  )
  const waiting = useAnalysisQueueStore(s => {
    if (typeof s.snapshot?.globalPendingCount === 'number') {
      return s.snapshot.globalPendingCount
    }
    return s.snapshot?.items?.filter(i => i.status === 'pending').length || 0
  })
  const videoBackfill = useAnalysisQueueStore(s => s.snapshot?.videoBackfill)
  const config = useConfigStore(s => s.config)
  const openSettings = useSettingsStore(s => s.openSettings)
  const openWorkspaceSettings = useSettingsStore(s => s.openWorkspaceSettings)
  const isSearchActive = useSearchStore(
    s => Boolean(s.globalSearchKeyword.trim()) || s.isSearchOverlayOpen
  )
  const wemmSearchStatusState = useSearchStore(s => s.wemmSearchStatusState)
  const wemmDegradedBannerDismissed = useSearchStore(s => s.wemmDegradedBannerDismissed)
  const dismissWemmDegradedBanner = useSearchStore(s => s.dismissWemmDegradedBanner)
  const { capabilities } = useAIServiceStatus()
  const [hardwareInfo, setHardwareInfo] = useState<HardwareInfo | null>(null)

  // 大模型统一网关快照状态，用于精准驱动轻量CPU引擎状态与未安装 cpu 模式自动纠偏
  // TM-W2 / J-02：废除原 3s 周期轮询，改为共享 push 订阅（与引擎设置页共用一条
  // 订阅与一个受控退避兜底控制器）；仅启动未就绪 / 断连窗口兜底拉取，就绪后停表。
  const { snapshot: llmSnapshot } = useLlmGatewaySnapshot()

  // 是否开启高级AI引擎（AI_SERVICE_MODE）：disabled / none = 仅基础AI引擎（Omni）生效
  const rawAiServiceMode = (config as any)?.AI_SERVICE_MODE
  const configuredMode = rawAiServiceMode || modelMode || 'local'
  // 存量老用户若历史配置停留在已下架的 cpu（pocket-cpu-int8-onnx）且物理资产未安装，
  // 无需等待打开设置页，直接按 local 处理并静默纠偏配置，避免卡死在「[轻量CPU引擎] 已停止」且吞掉未启动引导。
  const isStaleUninstalledCpuMode =
    configuredMode === 'cpu' && llmSnapshot?.installation?.cpu === 'not_installed'
  const editionPolicy = getEditionPolicy()
  const hasGenerativeLlm = editionPolicy.hasCapability('generative_llm')
  const hasPendingBackfill = editionPolicy.hasCapability('pending_backfill')
  const hasPluginCenter = editionPolicy.hasCapability('plugin_center')
  const isAdvancedAiEnabled =
    hasGenerativeLlm && rawAiServiceMode !== 'disabled' && rawAiServiceMode !== 'none'
  const currentAiServiceMode = isStaleUninstalledCpuMode ? 'local' : configuredMode
  const isCpuMode = !isStaleUninstalledCpuMode && currentAiServiceMode === 'cpu'

  const autoCorrectedCpuModeRef = useRef(false)
  const autoCorrectInFlightRef = useRef(false)
  const autoCorrectRunIdRef = useRef(0)
  // 仅在组件卸载（含 StrictMode 双挂载卸载）时作废在途纠偏并释放锁，
  // 避免运行期间 llmSnapshot 推送误取消正在执行的 setDesiredMode -> updateConfigValue 链路。
  useEffect(() => {
    return () => {
      autoCorrectRunIdRef.current += 1
      autoCorrectInFlightRef.current = false
    }
  }, [])
  useEffect(() => {
    if (!isStaleUninstalledCpuMode) {
      autoCorrectedCpuModeRef.current = false
      autoCorrectInFlightRef.current = false
      autoCorrectRunIdRef.current += 1
      return
    }
    if (
      rawAiServiceMode !== 'cpu' ||
      autoCorrectedCpuModeRef.current ||
      autoCorrectInFlightRef.current
    ) {
      return
    }
    const runId = ++autoCorrectRunIdRef.current
    autoCorrectInFlightRef.current = true
    void (async () => {
      try {
        // 先经网关落盘期望模式（同步更新 AI_SERVICE_MODE 与 AI_SERVICE_LAST_ENABLED_MODE），
        // 再同步渲染层 config store，避免双写竞态或失败后永久锁死不再重试。
        if (window.electronAPI?.llmGateway?.setDesiredMode) {
          await window.electronAPI.llmGateway.setDesiredMode('local')
        }
        if (autoCorrectRunIdRef.current !== runId) return
        await useConfigStore.getState().updateConfigValue('AI_SERVICE_MODE', 'local')
        if (autoCorrectRunIdRef.current !== runId) return
        // config-store.updateConfigValue 内部会捕获异常并写入 error 而不 rethrow，
        // 同时校验无写入错误且目标字段已落盘为 'local' 后才标记完成，防止并发配置写入串扰。
        const latestConfigState = useConfigStore.getState()
        if (
          !latestConfigState.error &&
          (latestConfigState.config as any)?.AI_SERVICE_MODE === 'local'
        ) {
          autoCorrectedCpuModeRef.current = true
        }
      } catch {
        // 失败时不置位 autoCorrectedCpuModeRef，允许后续快照刷新时安全重试
      } finally {
        if (autoCorrectRunIdRef.current === runId) {
          autoCorrectInFlightRef.current = false
        }
      }
    })()
  }, [isStaleUninstalledCpuMode, rawAiServiceMode, llmSnapshot])

  // Tier 2 引擎在线状态（PRD-0043 下载引导流）：共用 useEngineStore 统一快照与广播订阅
  const engineSnapshot = useEngineStore(s => s.snapshot)
  // 细粒度订阅本地生成式引擎节能休眠态（返回原始枚举字符串，仅状态跃迁时触发重渲染）
  const engineHibernationState = useHibernationStore(s => deriveEngineHibernationState(s.snapshot))
  const runtimeSlotPayload = useWemmRuntimeStore(s => s.payload)
  const runtimeLastConsumedErrorSeq = useWemmRuntimeStore(s => s.lastConsumedErrorSeq)
  const runtimeLastLlmInteractionAtMs = useWemmRuntimeStore(s => s.lastLlmInteractionAtMs)
  const runtimeErrorObservedBySlot = useWemmRuntimeStore(s => s.errorObservedBySlot)
  const runtimeVisibilityTickMs = useWemmRuntimeStore(s => s.visibilityTickMs)
  useEffect(() => {
    if (!hasGenerativeLlm) {
      return
    }
    const unsubEngine = useEngineStore.getState().subscribe()
    const unsubRuntime = useWemmRuntimeStore.getState().subscribe()
    const unsubHibernation = useHibernationStore.getState().subscribe()
    return () => {
      unsubEngine?.()
      unsubRuntime?.()
      unsubHibernation?.()
    }
  }, [hasGenerativeLlm])
  const engineOnline = engineSnapshot ? !!engineSnapshot.connected : null

  // 按子态记录「知道了」/ X 的 24 小时静默时间戳（覆盖引擎引导与高性能显卡推荐，条件解除后自动清零）
  const [engineGuideDismissedMap, setEngineGuideDismissedMap] = useState<EngineGuideDismissMap>(
    () => readEngineGuideDismissMap()
  )
  // 驱动 24h 静默到期自动恢复的时间锚点（含定时器与窗口聚焦/休眠唤醒刷新）
  const [dismissNowMs, setDismissNowMs] = useState<number>(() => Date.now())
  // 当前会话已收起的 AI 报错签名（报错消除或切换为新错误后自动重置）
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(null)

  // 一次性迁移清理历史永久布尔静默键，避免升级老用户残留死键
  useEffect(() => {
    try {
      window.localStorage.removeItem(LEGACY_ENGINE_GUIDE_DISMISSED_STORAGE_KEY)
    } catch {
      // 忽略本地存储异常
    }
  }, [])

  // 桌面端长驻超过 24h 或系统休眠唤醒后，自动推进时间锚点使到期静默恢复提示
  useEffect(() => {
    const timestamps = Object.values(engineGuideDismissedMap).filter(
      (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > 0
    )
    if (timestamps.length === 0) return

    const now = Date.now()
    const nextExpiry = timestamps.reduce<number | null>((minExp, ts) => {
      const exp = ts + ENGINE_GUIDE_DISMISS_TTL_MS
      if (exp <= now) return minExp
      return minExp === null ? exp : Math.min(minExp, exp)
    }, null)

    let timer: ReturnType<typeof setTimeout> | null = null
    if (nextExpiry !== null) {
      timer = setTimeout(
        () => {
          setDismissNowMs(Date.now())
        },
        Math.max(1000, nextExpiry - now + 100)
      )
    }

    const handleRefreshNow = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setDismissNowMs(Date.now())
    }
    window.addEventListener('focus', handleRefreshNow)
    document.addEventListener('visibilitychange', handleRefreshNow)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('focus', handleRefreshNow)
      document.removeEventListener('visibilitychange', handleRefreshNow)
    }
  }, [engineGuideDismissedMap])

  /**
   * 引导条点击链路（PRD-0043）：
   * 1. openSettings：即刻打开 desktop 的 AI 引擎配置设置页
   * 2. openUI({panel:'models'})：深链直达引擎模型列表页（openUI 内部已包含平稳拉起与就绪等待）
   */
  const handleEngineGuideClick = useCallback(async () => {
    openSettings(SettingsCategory.AI_ENGINE_CONFIG)
    const bridge = (window as any).electronAPI?.engineBridge
    if (bridge?.openUI) {
      await bridge.openUI({ panel: 'models' }).catch(() => {})
    } else if (bridge?.start) {
      await bridge.start().catch(() => {})
    }
  }, [openSettings])

  // 统一归一化错误文案与结构化错误码：
  // 无论 candidate 是含泛化码（SERVER_START_FAILED）的对象还是纯字符串，都先经 ErrorNormalizer 细化，
  // 确保 effectiveErrorCode 与 errorMessageDisplay 同源，杜绝 offline 态红字穿透或术语泄露。
  const { errorMessageDisplay, normalizedErrorMessage, effectiveErrorCode } = useMemo(() => {
    const candidate = error || lastError
    let normalizedCode: string | null = null
    let displayMsg: string | null = null

    if (candidate) {
      if (typeof candidate === 'object') {
        const normalized = ErrorNormalizer.normalize(
          candidate,
          (candidate.code || (candidate as any).type) as any,
          'Footer'
        )
        if (normalized.code && normalized.code !== 'UNKNOWN_ERROR') {
          normalizedCode = String(normalized.code)
        }
        const completeInfo = ErrorNormalizer.getCompleteErrorInfo(
          normalized.code || (normalized as any).type
        )
        displayMsg = pickFriendlyErrorText(normalized, completeInfo)
      } else if (typeof candidate === 'string' && candidate.trim()) {
        const normalized = ErrorNormalizer.normalize(candidate.trim(), undefined, 'Footer')
        if (normalized.code && normalized.code !== 'UNKNOWN_ERROR') {
          normalizedCode = String(normalized.code)
        }
        const completeInfo = ErrorNormalizer.getCompleteErrorInfo(
          normalized.code || (normalized as any).type
        )
        displayMsg = pickFriendlyErrorText(normalized, completeInfo)
      }
    }

    if (!displayMsg && currentAiServiceMode !== 'cloud') {
      const engineErr =
        engineSnapshot?.lastError || engineSnapshot?.raw?.last_error || engineSnapshot?.raw?.error
      if (typeof engineErr === 'string' && engineErr.trim()) {
        const normalized = ErrorNormalizer.normalize(engineErr.trim(), undefined, 'engine')
        if (!normalizedCode && normalized.code && normalized.code !== 'UNKNOWN_ERROR') {
          normalizedCode = String(normalized.code)
        }
        const completeInfo = ErrorNormalizer.getCompleteErrorInfo(
          normalized.code || (normalized as any).type
        )
        displayMsg = pickFriendlyErrorText(normalized, completeInfo)
      }
    }

    const engineCode = engineSnapshot?.lastErrorCode ? String(engineSnapshot.lastErrorCode) : null
    const finalCode =
      normalizedCode && !ErrorNormalizer.isGenericErrorCode(normalizedCode)
        ? normalizedCode
        : engineCode || normalizedCode

    return {
      errorMessageDisplay: displayMsg || t('AI服务异常'),
      normalizedErrorMessage: displayMsg,
      effectiveErrorCode: finalCode
    }
  }, [error, lastError, currentAiServiceMode, engineSnapshot, activeLanguage])

  // CPU 模式下的专用错误文案映射
  const cpuErrorMessage = useMemo(() => {
    if (!isCpuMode) return ''
    if (llmSnapshot?.unavailableReason === 'CRASH_LOOP') {
      return t('引擎曾连续异常退出，已熔断保护')
    }
    if (llmSnapshot?.unavailableReason === 'LOW_MEMORY') {
      return t('电脑可用内存较低，已暂停推理服务')
    }
    if (
      llmSnapshot?.unavailableReason === 'ENGINE_CRASHED' ||
      llmSnapshot?.runtime?.cpu === 'failed'
    ) {
      return llmSnapshot?.cpuLastError || t('轻量模型文件或运行时解析异常')
    }
    return ''
  }, [isCpuMode, llmSnapshot, activeLanguage])

  const isCloudApiKeyError = useMemo(() => {
    const msg = errorMessageDisplay || ''
    return (
      msg.includes('API') ||
      msg.includes('云端') ||
      msg.includes('密钥') ||
      (error as any)?.code === 'API_KEY_REQUIRED'
    )
  }, [errorMessageDisplay, error])

  const hasCpuError = Boolean(
    llmSnapshot?.unavailableReason === 'CRASH_LOOP' ||
    llmSnapshot?.unavailableReason === 'LOW_MEMORY' ||
    llmSnapshot?.unavailableReason === 'ENGINE_CRASHED' ||
    llmSnapshot?.runtime?.cpu === 'failed'
  )

  const finalErrorMessage = isCpuMode ? cpuErrorMessage : errorMessageDisplay

  const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)
  const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const runtimeSnapshot = useWorkspaceRuntimeContext(s => s.snapshot)
  const initializeRuntimeContext = useWorkspaceRuntimeContext(s => s.initialize)
  const disposeRuntimeContext = useWorkspaceRuntimeContext(s => s.dispose)
  const refreshRuntimeContext = useWorkspaceRuntimeContext(s => s.refresh)

  // 常驻握手工作区运行时上下文（引用计数保护，与设置弹窗共享同一底层推送订阅）
  useEffect(() => {
    void initializeRuntimeContext(currentWorkspaceDirectory?.id ?? null)
    return () => {
      disposeRuntimeContext()
    }
  }, [currentWorkspaceDirectory?.id, initializeRuntimeContext, disposeRuntimeContext])

  // SLICE-08：渲染层收口全局旁路 —— 结合当前工作区配置与运行时上下文派生有效分析模式
  const resolveEffectiveAnalysisMode = (
    workspaceConfigRaw?: Parameters<typeof parseWorkspaceConfig>[0]
  ): string => {
    if (runtimeSnapshot && !runtimeSnapshot.generativeAiEnabled) {
      return 'simple'
    }
    if (workspaceConfigRaw) {
      const parsed = parseWorkspaceConfig(workspaceConfigRaw)
      if (parsed.status === 'ready') {
        return parsed.overrides?.analysisMode ?? parsed.baseAIConfig?.analysisMode ?? 'quick_name'
      }
    }
    return config?.analysisMode ?? 'quick_name'
  }

  const displayAnalysisMode = useMemo(() => {
    return resolveEffectiveAnalysisMode(currentWorkspaceDirectory?.workspace_config)
  }, [currentWorkspaceDirectory?.workspace_config, config?.analysisMode, runtimeSnapshot])

  const recoverableNonVideoCount = runtimeSnapshot?.recoverableNonVideoCount ?? 0
  const recoverablePendingVideoCount = runtimeSnapshot?.recoverablePendingVideoCount ?? 0
  const recoverableCount = recoverableNonVideoCount + recoverablePendingVideoCount

  /** 打开「待补全文件」设置页（工作区配置 → 待补全文件 Tab） */
  const handleOpenRecoveryQueue = useCallback(() => {
    const wsId = currentWorkspaceDirectory?.id
    if (wsId != null) {
      void openWorkspaceSettings({ workspaceId: wsId, targetTab: 'recovery_queue' })
    } else {
      void openSettings(SettingsCategory.WORKSPACE_CONFIG)
    }
  }, [currentWorkspaceDirectory?.id, openWorkspaceSettings, openSettings])

  const runningWorkspace = useMemo(() => {
    if (analyzing?.workspaceId == null) return null
    return workspaceDirectories.find(w => String(w.id) === String(analyzing.workspaceId)) || null
  }, [workspaceDirectories, analyzing?.workspaceId])

  useEffect(() => {
    if (window.electronAPI && typeof window.electronAPI.getHardwareInfo === 'function') {
      window.electronAPI.getHardwareInfo().then(setHardwareInfo)
    }
  }, [])

  // 服务切换/初始化等过渡状态：此期间模型信息可能仍是旧模型，不应展示推荐提示
  const isLocalEngineNotReady =
    currentAiServiceMode === 'local' &&
    isAdvancedAiEnabled &&
    !isCpuMode &&
    engineSnapshot !== null &&
    (!engineSnapshot.connected ||
      (engineSnapshot.raw?.status !== 'ready' && engineSnapshot.raw?.status !== 'processing'))
  const isModelTransitioning =
    serviceStatus === AIServiceStatus.RESTARTING ||
    serviceStatus === AIServiceStatus.INITIALIZING ||
    serviceStatus === AIServiceStatus.LOADING ||
    serviceStatus === AIServiceStatus.CONNECTING ||
    serviceStatus === AIServiceStatus.STOPPED ||
    serviceStatus === AIServiceStatus.PENDING ||
    serviceStatus === AIServiceStatus.CONFIGURING ||
    isLocalEngineNotReady

  const shouldShowRecommendation = useMemo(() => {
    // 仅在已开启高级AI引擎且选择萤核AI引擎（本地模式）时才检测推荐；
    // 高级AI引擎禁用/云端模式下不展示（基础AI引擎不涉及模型切换）
    if (!isAdvancedAiEnabled) return false
    if (!hardwareInfo || modelMode !== 'local' || vramRequiredGB === undefined) return false

    // 服务切换/初始化期间不展示推荐，避免沿用旧模型信息造成误导
    if (isModelTransitioning) return false

    // 如果用户切换到 totalSize >= 1G 的模型，就不再显示推荐
    // 1GB = 1024 * 1024 * 1024 bytes
    if (totalSizeBytes && totalSizeBytes >= 1073741824) {
      return false
    }

    // 如果 VRAM >= 4G 且当前选择的模型显存需求 <= 2G，显示推荐
    const totalVram = hardwareInfo.vramGB || 0
    return totalVram >= 4 && vramRequiredGB <= 2
  }, [
    isAdvancedAiEnabled,
    hardwareInfo,
    modelMode,
    vramRequiredGB,
    totalSizeBytes,
    isModelTransitioning
  ])

  // 统一通过共享纯函数提取分渠道版本配置（兼容 nextVersion / NEXT_VERSION 大小写键）
  const nextVersion = selectNextVersionInfo(config as Record<string, unknown> | null | undefined)

  function getFooterDisplay(status: AIServiceStatus) {
    if (isCpuMode) {
      // 网关快照尚未首次水合时，不提前闪烁「[轻量CPU引擎] 已停止」，避免老配置冷启动抖动
      if (llmSnapshot === null && status !== AIServiceStatus.PROCESSING) {
        return {
          text: t('AI 服务未就绪'),
          icon: 'radio_button_unchecked',
          color: 'text-gray-400'
        }
      }
      const cpuHeader = `[${t('轻量CPU引擎')}]`
      const cpuRuntime = llmSnapshot?.runtime?.cpu || 'stopped'
      const unavailableReason = llmSnapshot?.unavailableReason

      // 真实调用到了轻量CPU引擎进行生成式推理
      if (status === AIServiceStatus.PROCESSING) {
        return {
          text: `${cpuHeader} ${t('推理中')}`,
          icon: 'auto_awesome',
          color: 'text-purple-500',
          animate: 'animate-pulse'
        }
      }
      if (unavailableReason === 'CRASH_LOOP') {
        return {
          text: `${cpuHeader} ${t('服务异常')}`,
          icon: 'error_outline',
          color: 'text-red-500'
        }
      }
      if (unavailableReason === 'LOW_MEMORY') {
        return {
          text: `${cpuHeader} ${t('内存不足')}`,
          icon: 'warning',
          color: 'text-amber-500'
        }
      }
      if (
        unavailableReason === 'ENGINE_CRASHED' ||
        cpuRuntime === 'failed' ||
        status === AIServiceStatus.ERROR
      ) {
        return {
          text: `${cpuHeader} ${t('服务异常')}`,
          icon: 'error_outline',
          color: 'text-red-500'
        }
      }
      if (
        cpuRuntime === 'loading' ||
        status === AIServiceStatus.LOADING ||
        status === AIServiceStatus.INITIALIZING
      ) {
        return {
          text: `${cpuHeader} ${t('启动中')}`,
          icon: 'sync',
          color: 'text-blue-500',
          animate: 'animate-spin'
        }
      }
      if (cpuRuntime === 'ready' || status === AIServiceStatus.IDLE) {
        return {
          text: `${cpuHeader} ${t('已就绪')}`,
          icon: 'check_circle',
          color: 'text-green-500'
        }
      }
      // 停止 / 未启动状态
      return {
        text: `${cpuHeader} ${t('已停止')}`,
        icon: 'stop_circle',
        color: 'text-gray-400'
      }
    }

    // 「兼容模式」标记的权威来源是引擎列表（/api/engine/list）的 matchType：
    // 仅当当前激活引擎被引擎端标记为 matchType === 'compatible' 时才展示，
    // 不依赖可能过期的 AI_ENGINE_DRIVER_COMPATIBLE_MODE / AI_ENGINE_FORCE_CPU_MODE 配置项，
    // 也不做 backend 含 'vulkan' 的粗粒度字符串判断（Vulkan 可能是「最佳匹配」而非兼容模式）。
    // 严格判定云端/本地模式：仅明确处于 cloud 模式时展示「云端」，避免未开启云端或 modelMode 未初始化时误回落为 [云端]
    const effectiveModelMode: 'local' | 'cloud' =
      currentAiServiceMode === 'cloud'
        ? 'cloud'
        : currentAiServiceMode === 'local'
          ? 'local'
          : modelMode === 'cloud'
            ? 'cloud'
            : 'local'
    const isCompatible =
      effectiveModelMode === 'local' && engineSnapshot?.backendMatchType === 'compatible'
    const modeName = effectiveModelMode === 'cloud' ? t('云端') : t('本地')
    const compatibleLabel = isCompatible ? t('兼容模式') + '-' : ''
    const activeBackend =
      effectiveModelMode === 'local' ? engineSnapshot?.backend || backend : backend
    const rawActiveModelName =
      effectiveModelMode === 'local' ? engineSnapshot?.modelName || modelName : modelName
    const validModelName =
      rawActiveModelName && rawActiveModelName !== 'unknown' ? rawActiveModelName : null
    const formattedBackend = formatBackendLabel(activeBackend)
    const backendLabel =
      effectiveModelMode === 'local' && formattedBackend ? ` ${formattedBackend}` : ''
    const header = `[${modeName}]${compatibleLabel}${backendLabel}`
    let modelInfo = header

    if (effectiveModelMode === 'cloud') {
      const displayProvider = provider || ''

      if (displayProvider && validModelName) {
        modelInfo = `${header} ${displayProvider} - ${validModelName}`
      } else if (validModelName) {
        modelInfo = `${header} ${validModelName}`
      }
    } else if (effectiveModelMode === 'local' && validModelName) {
      // 优化：在本地模式下，如果提供商不是 'local' 或 'unknown'，则也显示提供商名称（如 Ollama）
      const displayProvider =
        provider && provider !== 'local' && provider !== 'unknown' ? provider : ''
      if (displayProvider) {
        modelInfo = `${header} ${displayProvider} - ${validModelName}`
      } else {
        modelInfo = `${header} ${validModelName}`
      }
    }

    if (capabilities) {
      const supportedTypes = []
      if (capabilities.supportsImage) supportedTypes.push(t('图片'))
      if (capabilities.supportsAudio) supportedTypes.push(t('音频'))
      if (capabilities.supportsVideo) supportedTypes.push(t('视频'))
      if (supportedTypes.length > 0) {
        modelInfo += `[${t('支持')}: ${supportedTypes.join('、')}]`
      }
    }

    switch (status) {
      case AIServiceStatus.UNINITIALIZED:
        return {
          text: t('AI 服务未就绪'),
          icon: 'radio_button_unchecked',
          color: 'text-gray-400'
        }
      case AIServiceStatus.CONFIGURING:
        return {
          text: t('正在配置 AI 服务...'),
          icon: 'settings',
          color: 'text-blue-400',
          animate: 'animate-spin'
        }
      case AIServiceStatus.INITIALIZING:
        return {
          text: t('正在初始化 AI 引擎...'),
          icon: 'sync',
          color: 'text-blue-500',
          animate: 'animate-spin'
        }
      case AIServiceStatus.RESTARTING:
        return {
          text: t('正在重启 AI 服务...'),
          icon: 'restart_alt',
          color: 'text-orange-400',
          animate: 'animate-spin'
        }
      case AIServiceStatus.STOPPED:
        return {
          text: validModelName
            ? t('{modelInfo} 生成式AI引擎未启动', { modelInfo })
            : t('生成式AI引擎未启动'),
          icon: 'stop_circle',
          color: 'text-gray-400'
        }
      case AIServiceStatus.PENDING:
        return {
          text:
            effectiveModelMode === 'local'
              ? t('{modelInfo} 模型已就绪，等待加载', { modelInfo })
              : t('{modelInfo} 配置已加载，等待连接', { modelInfo }),
          icon: 'pause_circle_outline',
          color: 'text-blue-500'
        }
      case AIServiceStatus.LOADING:
        return {
          text: t('{modelInfo} 模型资源加载中...', { modelInfo }),
          icon: 'downloading',
          color: 'text-yellow-500',
          animate: 'animate-pulse'
        }
      case AIServiceStatus.CONNECTING:
        return {
          text: t('{modelInfo} 正在测试服务连接...', { modelInfo }),
          icon: 'swap_calls',
          color: 'text-orange-500',
          animate: 'animate-bounce'
        }
      case AIServiceStatus.IDLE:
        return {
          text: t('{modelInfo} AI 服务就绪', { modelInfo }),
          icon: 'check_circle',
          color: 'text-green-500'
        }
      case AIServiceStatus.PROCESSING:
        return {
          text: t('{modelInfo} AI 分析进行中...', { modelInfo }),
          icon: 'auto_awesome',
          color: 'text-purple-500',
          animate: 'animate-pulse'
        }

      case AIServiceStatus.ERROR: {
        const safeErrorStr = normalizedErrorMessage || t('未知错误')
        return {
          text: t('{modelInfo} 服务异常: {error}', {
            modelInfo,
            error: safeErrorStr
          }),
          icon: 'error_outline',
          color: 'text-red-500'
        }
      }
      default:
        return {
          text: t('状态未知'),
          icon: 'help',
          color: 'text-gray-500'
        }
    }
  }

  const isQueueAnalyzing = analyzing !== null
  // 队列仍在运行（含单文件完成、切换至下一个文件的间隙）或预热/分析阶段时，统一视为活跃分析中
  const isQueueActive =
    !isPaused &&
    (isQueueAnalyzing ||
      isQueueRunning ||
      lifecyclePhase === 'warming_up' ||
      lifecyclePhase === 'analyzing')
  const prevQueueActiveRef = useRef(isQueueActive)

  // 当分析队列从「分析中」落回「空闲」时，若本地引擎快照仍停在 processing，立即拉取一次实时快照，
  // 防止 SSE 尾帧延迟或丢帧导致 Footer 长时间停留在「AI 分析进行中...」
  useEffect(() => {
    const wasActive = prevQueueActiveRef.current
    prevQueueActiveRef.current = isQueueActive
    if (
      wasActive &&
      !isQueueActive &&
      !isCpuMode &&
      isAdvancedAiEnabled &&
      currentAiServiceMode === 'local' &&
      engineSnapshot?.raw?.status === 'processing'
    ) {
      void useEngineStore.getState().load({ recordFailure: false })
    }
  }, [
    isQueueActive,
    isCpuMode,
    isAdvancedAiEnabled,
    currentAiServiceMode,
    engineSnapshot?.raw?.status
  ])

  // 本地模式下以 Tier 2 引擎真实运行态（engineSnapshot）为准驱动 Footer 状态
  // 注意：高级AI引擎未开启（isAdvancedAiEnabled 已在上方计算）时，Tier 2 引擎探活离线属预期，
  // 不应把状态强制覆盖为 STOPPED，直接回落展示基础AI引擎自身的状态（serviceStatus）。
  const effectiveStatus = useMemo(() => {
    // 轻量CPU引擎状态展示：以真实调用到了生成式引擎（serviceStatus === PROCESSING）为准，
    // 未调用时按底层轻量底座实际运行时（ready/loading/failed/stopped）展示就绪等真实态
    if (isCpuMode) {
      if (serviceStatus === AIServiceStatus.PROCESSING) {
        return AIServiceStatus.PROCESSING
      }
      const cpuRuntime = llmSnapshot?.runtime?.cpu || 'stopped'
      if (cpuRuntime === 'loading') return AIServiceStatus.LOADING
      if (cpuRuntime === 'ready') return AIServiceStatus.IDLE
      if (cpuRuntime === 'failed') return AIServiceStatus.ERROR
      return AIServiceStatus.STOPPED
    }

    // 队列正在分析、运行中（文件切换间隙）或预热中：优先展示进行中，
    // 避免每分析完一个文件在切换下一个文件的间隙瞬间落回 STOPPED 并闪出「生成式引擎待配置」通栏
    if (isQueueActive) {
      return AIServiceStatus.PROCESSING
    }

    // 本地萤核引擎模式：以引擎真实快照为准（队列已空闲且引擎已 ready 时立即恢复就绪，
    // 不被 modelStore 中滞留的陈旧 serviceStatus === PROCESSING 拖住）
    if (currentAiServiceMode === 'local' && isAdvancedAiEnabled) {
      if (engineOnline === false) {
        return AIServiceStatus.STOPPED
      }
      if (engineSnapshot?.connected) {
        if (
          engineSnapshot.raw?.status === 'processing' ||
          engineSnapshot.raw?.status === 'model_loading'
        ) {
          return AIServiceStatus.PROCESSING
        }
        if (engineSnapshot.raw?.status === 'ready') {
          return AIServiceStatus.IDLE
        }
        if (engineSnapshot.raw?.status === 'starting') {
          return AIServiceStatus.INITIALIZING
        }
        if (engineSnapshot.raw?.status === 'error') {
          return AIServiceStatus.ERROR
        }
        // 引擎已连接但 AI 推理服务未启动（status: "stopped"）
        return AIServiceStatus.STOPPED
      }
    }

    if (serviceStatus === AIServiceStatus.PROCESSING) {
      return AIServiceStatus.PROCESSING
    }
    return serviceStatus
  }, [
    isQueueActive,
    isCpuMode,
    llmSnapshot,
    currentAiServiceMode,
    engineOnline,
    engineSnapshot,
    serviceStatus,
    isAdvancedAiEnabled
  ])

  const aiServiceInfo = getFooterDisplay(effectiveStatus)

  // 从桥接快照获取权威配置就绪态（向后兼容未带 setupState 字段的旧快照）
  const derivedSetupState: EngineSetupStateUI | null = useMemo(
    () => deriveEngineSetupState(engineSnapshot),
    [engineSnapshot]
  )

  const engineReportedError = Boolean(
    engineSnapshot?.connected && engineSnapshot?.raw?.status === 'error'
  )

  // 纯函数统一裁决：首次安装/配置引导、高性能显卡推荐、探活防闪烁、初始化缺失错误抑制与上方通栏互斥
  const enginePresentation = useMemo(
    () =>
      resolveFooterEnginePresentation({
        currentAiServiceMode,
        isAdvancedAiEnabled,
        isCpuMode,
        effectiveStatus,
        serviceStatus,
        effectiveErrorCode,
        hasStoreError: Boolean(error),
        engineReportedError,
        isCloudApiKeyError,
        hasCpuError,
        showRecommendation: shouldShowRecommendation,
        engineGuideDismissedMap,
        nowMs: dismissNowMs,
        setupState: derivedSetupState,
        isEngineHibernated: engineHibernationState === 'hibernated',
        isEngineWaking: engineHibernationState === 'waking'
      }),
    [
      currentAiServiceMode,
      isAdvancedAiEnabled,
      isCpuMode,
      effectiveStatus,
      serviceStatus,
      effectiveErrorCode,
      error,
      engineReportedError,
      isCloudApiKeyError,
      hasCpuError,
      shouldShowRecommendation,
      engineGuideDismissedMap,
      dismissNowMs,
      derivedSetupState,
      engineHibernationState
    ]
  )

  const {
    isProbing,
    guideVariant,
    isCurrentGuideDismissed,
    topBanner,
    showAiError,
    hibernationDisplay
  } = enginePresentation

  // 当前报错签名：用于会话内关闭同一条报错；错误恢复或变成新报错（含 A->B->A 连续切换）时自动重置
  const errorIdSuffix = isCpuMode
    ? 'cpu'
    : String(error?.code || (error as any)?.type || effectiveErrorCode || 'general')
  const currentErrorKey = showAiError ? `${errorIdSuffix}::${finalErrorMessage}` : null

  useEffect(() => {
    if (dismissedErrorKey !== null && currentErrorKey !== dismissedErrorKey) {
      setDismissedErrorKey(null)
    }
  }, [currentErrorKey, dismissedErrorKey])

  // 引擎进入真实就绪态（已连接且推理服务运行中、非探测态且无任何引导子态）后，自动清零三个引擎引导子态的 24h 静默记录（保留推荐子态）
  useEffect(() => {
    const hasEngineGuideDismiss =
      'install_engine' in engineGuideDismissedMap ||
      'setup_model' in engineGuideDismissedMap ||
      'engine_offline' in engineGuideDismissedMap
    // 必须校验本地生成式引擎真实运行态，不能依赖会被 Omni 队列分析置为 PROCESSING 的 effectiveStatus
    const isLocalEngineRunning =
      engineSnapshot?.raw?.status === 'ready' || engineSnapshot?.raw?.status === 'processing'
    if (
      !isProbing &&
      currentAiServiceMode === 'local' &&
      isAdvancedAiEnabled &&
      !isCpuMode &&
      derivedSetupState === 'ready' &&
      guideVariant === 'none' &&
      engineSnapshot?.connected === true &&
      isLocalEngineRunning &&
      hasEngineGuideDismiss
    ) {
      const next = clearEngineGuideDismissVariants(
        engineGuideDismissedMap,
        ['install_engine', 'setup_model', 'engine_offline'],
        { clearLegacyKey: true }
      )
      if (next !== engineGuideDismissedMap) {
        setEngineGuideDismissedMap(next)
      }
    }
  }, [
    isProbing,
    currentAiServiceMode,
    isAdvancedAiEnabled,
    isCpuMode,
    derivedSetupState,
    guideVariant,
    engineSnapshot?.connected,
    engineSnapshot?.raw?.status,
    engineGuideDismissedMap
  ])

  // 高性能显卡模型推荐自动清零：仅在本地引擎已就绪连接、硬件与模型水合完成且明确不再触发推荐时清零，避免冷启动误清
  useEffect(() => {
    if (
      !isProbing &&
      currentAiServiceMode === 'local' &&
      isAdvancedAiEnabled &&
      !isCpuMode &&
      modelMode === 'local' &&
      derivedSetupState === 'ready' &&
      engineSnapshot?.connected === true &&
      !isModelTransitioning &&
      hardwareInfo !== null &&
      vramRequiredGB !== undefined &&
      !shouldShowRecommendation &&
      'gpu_recommendation' in engineGuideDismissedMap
    ) {
      const next = clearEngineGuideDismissVariants(engineGuideDismissedMap, ['gpu_recommendation'])
      if (next !== engineGuideDismissedMap) {
        setEngineGuideDismissedMap(next)
      }
    }
  }, [
    isProbing,
    currentAiServiceMode,
    isAdvancedAiEnabled,
    isCpuMode,
    modelMode,
    derivedSetupState,
    engineSnapshot?.connected,
    isModelTransitioning,
    hardwareInfo,
    vramRequiredGB,
    shouldShowRecommendation,
    engineGuideDismissedMap
  ])

  const handleDismissEngineGuide = useCallback(
    (e?: React.MouseEvent) => {
      e?.stopPropagation()
      if (guideVariant === 'none') return
      const now = Date.now()
      const next = recordEngineGuideDismiss(engineGuideDismissedMap, guideVariant, now)
      setDismissNowMs(now)
      setEngineGuideDismissedMap(next)
    },
    [engineGuideDismissedMap, guideVariant]
  )

  const handleDismissRecommendation = useCallback(
    (e?: React.MouseEvent) => {
      e?.stopPropagation()
      const now = Date.now()
      const next = recordEngineGuideDismiss(engineGuideDismissedMap, 'gpu_recommendation', now)
      setDismissNowMs(now)
      setEngineGuideDismissedMap(next)
    },
    [engineGuideDismissedMap]
  )

  const handleDismissErrorBanner = useCallback(
    (e?: React.MouseEvent) => {
      e?.stopPropagation()
      if (currentErrorKey) {
        setDismissedErrorKey(currentErrorKey)
      }
    },
    [currentErrorKey]
  )

  const activeFooterSlot: FooterActiveSlotSelection = useMemo(() => {
    const now =
      runtimeVisibilityTickMs > 0 ? Math.max(Date.now(), runtimeVisibilityTickMs) : Date.now()
    return selectActiveFooterSlot(
      enginePresentation,
      {
        payload: runtimeSlotPayload,
        lastConsumedErrorSeq: runtimeLastConsumedErrorSeq,
        lastLlmInteractionAtMs: runtimeLastLlmInteractionAtMs,
        errorObservedBySlot: runtimeErrorObservedBySlot
      },
      now
    )
  }, [
    enginePresentation,
    runtimeSlotPayload,
    runtimeLastConsumedErrorSeq,
    runtimeLastLlmInteractionAtMs,
    runtimeErrorObservedBySlot,
    runtimeVisibilityTickMs
  ])

  // 影音增强错误态本机 15s TTL 自动淡出定时器（收敛为标量依赖，避免无关重渲染重置计时）
  const isErrorOverlay =
    activeFooterSlot.kind === 'wemm_overlay' && activeFooterSlot.state === 'error'
  const errorSlotId = isErrorOverlay ? activeFooterSlot.slotId : null
  const errorObservedAtMs = errorSlotId
    ? (runtimeErrorObservedBySlot[errorSlotId]?.observedAtMs ?? null)
    : null

  useEffect(() => {
    if (!isErrorOverlay || !errorSlotId || errorObservedAtMs === null) return
    const expireAtMs = errorObservedAtMs + WEMM_FOOTER_ERROR_TTL_MS
    const remainingMs = expireAtMs - Date.now()
    if (remainingMs <= 0) {
      useWemmRuntimeStore.getState().bumpVisibilityTick(Math.max(Date.now(), expireAtMs))
      return
    }
    const timer = setTimeout(() => {
      useWemmRuntimeStore.getState().bumpVisibilityTick(Math.max(Date.now(), expireAtMs))
    }, remainingMs + 50)
    return () => clearTimeout(timer)
  }, [isErrorOverlay, errorSlotId, errorObservedAtMs])

  const baseEffectiveAiServiceInfo =
    hibernationDisplay === 'waking'
      ? {
          text: t('正在唤醒生成式引擎...'),
          icon: 'sync',
          color: 'text-blue-500',
          animate: 'animate-spin'
        }
      : isProbing
        ? {
            text: t('AI 服务未就绪'),
            icon: 'radio_button_unchecked',
            color: 'text-gray-400'
          }
        : guideVariant === 'install_engine'
          ? {
              text: t('未安装生成式引擎'),
              icon: 'stop_circle',
              color: isCurrentGuideDismissed ? 'text-gray-400' : 'text-muted-foreground'
            }
          : guideVariant === 'setup_model'
            ? {
                text: t('生成式引擎待配置'),
                icon: 'stop_circle',
                color: isCurrentGuideDismissed ? 'text-gray-400' : 'text-muted-foreground'
              }
            : guideVariant === 'engine_offline'
              ? {
                  text: t('生成式引擎未启动'),
                  icon: 'radio_button_unchecked',
                  color: isCurrentGuideDismissed ? 'text-gray-400' : 'text-muted-foreground'
                }
              : hibernationDisplay === 'hibernated'
                ? {
                    text: t('生成式引擎节能休眠中'),
                    icon: 'bedtime',
                    color: 'text-emerald-600 dark:text-emerald-400'
                  }
                : aiServiceInfo

  // 影音增强单行热切换覆盖层（显式 switch + 内联静态 t('...') 字面量，严禁动态 t() 与内部术语）
  const effectiveAiServiceInfo = useMemo(() => {
    if (activeFooterSlot.kind !== 'wemm_overlay') {
      return baseEffectiveAiServiceInfo
    }
    switch (activeFooterSlot.state) {
      case 'swapping': {
        const text =
          activeFooterSlot.swappingTo === 'llm'
            ? t('正在切换回通用 AI 助手...')
            : activeFooterSlot.slotId === 'wemm_video'
              ? t('正在切换至原生视频理解引擎...')
              : t('正在切换至音画联合检索引擎...')
        return { text, icon: 'sync', color: 'text-blue-500', animate: 'animate-spin' }
      }
      case 'cooling_down': {
        const text =
          activeFooterSlot.cooldownRemainingSec > 0
            ? t('正在释放显存缓冲（约 {sec} 秒）...', {
                sec: activeFooterSlot.cooldownRemainingSec
              })
            : t('正在释放显存缓冲...')
        return { text, icon: 'hourglass_top', color: 'text-amber-500' }
      }
      case 'starting': {
        const text =
          activeFooterSlot.slotId === 'wemm_video'
            ? t('正在准备原生视频理解引擎...')
            : t('正在准备音画联合检索引擎...')
        return { text, icon: 'sync', color: 'text-blue-500', animate: 'animate-spin' }
      }
      case 'serving': {
        const text =
          activeFooterSlot.slotId === 'wemm_video'
            ? t('原生视频理解引擎运行中')
            : t('音画联合检索引擎运行中')
        return { text, icon: 'auto_awesome', color: 'text-emerald-600 dark:text-emerald-400' }
      }
      case 'error':
        return {
          text: t('影音深度增强暂时不可用，请前往设置查看'),
          icon: 'error_outline',
          color: 'text-amber-600 dark:text-amber-400'
        }
      default:
        return baseEffectiveAiServiceInfo
    }
  }, [activeFooterSlot, baseEffectiveAiServiceInfo, activeLanguage])

  // Footer 上方统一 AI 提示通栏（严格互斥：AI 报错 > 高性能显卡推荐 > 生成式引擎未就绪引导）
  // 全部共用 FooterNoticeBanner，确保 Footer 内部左下角始终保持单行不拥挤
  const topAiNoticeBanner = useMemo(() => {
    if (topBanner === 'error') {
      if (!currentErrorKey || dismissedErrorKey === currentErrorKey) return null
      return {
        tone: 'error' as const,
        testId: 'footer-error-banner',
        message: finalErrorMessage,
        actionLabel: t('查看原因'),
        actionTitle: t('点击查看AI服务错误详情'),
        actionTestId: 'footer-error-detail-cta',
        dismissTextTestId: 'footer-dismiss-error-banner',
        dismissTextTitle: t('收起当前错误提示'),
        closeButtonTestId: 'footer-close-error-banner',
        onAction: () =>
          isCpuMode ? openSettings(SettingsCategory.AI_ENGINE_CONFIG) : openErrorDialog(),
        onDismiss: handleDismissErrorBanner
      }
    }
    if (topBanner === 'recommendation') {
      return {
        tone: 'amber' as const,
        testId: 'footer-recommendation-banner',
        message: t('检测到您有高性能显卡，请切换更聪明的AI模型'),
        actionLabel: t('立即设置'),
        actionTitle: t('检测到您有高性能显卡，请切换更聪明的AI模型，立即设置'),
        actionTestId: 'footer-recommendation-cta',
        dismissTextTestId: 'footer-dismiss-recommendation',
        dismissTextTitle: t('收起提示，24 小时内不再提醒'),
        closeButtonTestId: 'footer-close-recommendation',
        onAction: () => openSettings(SettingsCategory.AI_ENGINE_CONFIG),
        onDismiss: handleDismissRecommendation
      }
    }
    if (topBanner === 'first_run_guide') {
      if (guideVariant === 'install_engine') {
        return {
          tone: 'amber' as const,
          testId: 'engine-initial-setup-bar',
          message: t('未安装生成式引擎：安装后才能获得更自然且完整的智能文件名和文本、图片描述'),
          actionLabel: t('立即安装'),
          actionTitle: t('安装生成式引擎后才能获得更自然且完整的智能文件名和文本、图片描述'),
          actionTestId: 'footer-enable-engine-cta',
          dismissTextTestId: 'footer-dismiss-engine-guide',
          dismissTextTitle: t('收起提示，24 小时内不再提醒当前状态'),
          closeButtonTestId: 'footer-close-engine-guide',
          onAction: () => openSettings(SettingsCategory.AI_ENGINE_CONFIG),
          onDismiss: handleDismissEngineGuide
        }
      }
      if (guideVariant === 'setup_model') {
        return {
          tone: 'amber' as const,
          testId: 'engine-initial-setup-bar',
          message: t('生成式引擎待配置：配置后才能获得更自然且完整的智能文件名和文本、图片描述'),
          actionLabel: t('立即启用'),
          actionTitle: t('可选增强功能：配置后才能获得更自然且完整的智能文件名和文本、图片描述'),
          actionTestId: 'footer-enable-engine-cta',
          dismissTextTestId: 'footer-dismiss-engine-guide',
          dismissTextTitle: t('收起提示，24 小时内不再提醒当前状态'),
          closeButtonTestId: 'footer-close-engine-guide',
          onAction: () => openSettings(SettingsCategory.AI_ENGINE_CONFIG),
          onDismiss: handleDismissEngineGuide
        }
      }
      if (guideVariant === 'engine_offline') {
        return {
          tone: 'amber' as const,
          testId: 'engine-guide-bar',
          message: t(
            '生成式引擎未启动：当前使用内置基础引擎，启用生成式引擎才能获得更自然且完整的智能文件名和文本、图片描述'
          ),
          actionLabel: t('立即启用'),
          actionTitle: t('可选项：启用后才能获得更自然且完整的智能文件名和文本、图片描述'),
          actionTestId: 'footer-enable-engine-cta',
          dismissTextTestId: 'footer-dismiss-engine-guide',
          dismissTextTitle: t('收起提示，24 小时内不再提醒当前状态'),
          closeButtonTestId: 'footer-close-engine-guide',
          onAction: () => void handleEngineGuideClick(),
          onDismiss: handleDismissEngineGuide
        }
      }
    }
    return null
  }, [
    topBanner,
    currentErrorKey,
    dismissedErrorKey,
    finalErrorMessage,
    isCpuMode,
    guideVariant,
    openSettings,
    openErrorDialog,
    handleDismissErrorBanner,
    handleDismissRecommendation,
    handleDismissEngineGuide,
    handleEngineGuideClick,
    activeLanguage
  ])

  // 高级AI引擎禁用时：基础AI引擎（Omni）为实际生效引擎，Footer 展示其启动与连接状态
  // Omni 主进程在状态跃迁点（启动就绪/退出/停止）主动推送 omni:status-changed，
  // 渲染进程仅订阅推送 + 挂载时做一次初始查询，不做周期轮询
  const [omniStatus, setOmniStatus] = useState<{ running: boolean; version: string | null } | null>(
    null
  )
  useEffect(() => {
    if (isAdvancedAiEnabled) {
      setOmniStatus(null)
      return
    }
    let cancelled = false
    // 挂载时先做一次初始查询，避免等待下一次状态跃迁才能显示
    window.electronAPI?.getOmniStatus?.().then(status => {
      if (!cancelled && status) {
        setOmniStatus(status)
      }
    })
    // 订阅主进程主动推送
    const unsub = window.electronAPI?.onOmniStatusChanged?.(status => {
      if (!cancelled && status) {
        setOmniStatus(status)
      }
    })
    return () => {
      cancelled = true
      unsub?.()
    }
  }, [isAdvancedAiEnabled])

  // 高级AI引擎禁用时的基础AI引擎（Omni）状态文案：分析中 → 检索式引擎分析中；空闲时按探活展示就绪/未运行
  const omniAiServiceInfo = useMemo(() => {
    if (isQueueActive) {
      return {
        text: t('{modelInfo} AI 分析进行中...', { modelInfo: `[${t('检索式引擎')}]` }),
        icon: 'auto_awesome',
        color: 'text-purple-500',
        animate: 'animate-pulse'
      }
    }
    if (omniStatus?.running) {
      return {
        text: t('[检索式引擎] Omni 服务就绪'),
        icon: 'check_circle',
        color: 'text-green-500',
        animate: undefined as string | undefined
      }
    }
    return {
      text: t('[检索式引擎] Omni 服务未运行'),
      icon: 'radio_button_unchecked',
      color: 'text-gray-400',
      animate: undefined as string | undefined
    }
  }, [isQueueActive, omniStatus, activeLanguage])

  // 本地生成式引擎当前明确不可用（如未安装模型/未装后端/离线/报错，或推理服务处于 stopped）时，
  // 队列文件分析实际由内置检索式引擎（Omni）执行，不得误报「[本地] ... AI 分析进行中...」。
  const isLocalEngineNotAnalyzing =
    currentAiServiceMode === 'local' &&
    isAdvancedAiEnabled &&
    !isCpuMode &&
    (isLocalGenerativeEngineUnavailable(engineSnapshot, effectiveErrorCode) ||
      (engineSnapshot?.connected === true && engineSnapshot.raw?.status === 'stopped'))

  // 轻量CPU引擎模式但未实际参与生成式推理且非启动中时，
  // 队列文件分析同样由内置检索式引擎（Omni）执行，不得误报「[轻量CPU引擎] 已停止」。
  const cpuRuntime = llmSnapshot?.runtime?.cpu || 'stopped'
  const isCpuEngineStarting =
    cpuRuntime === 'loading' ||
    serviceStatus === AIServiceStatus.LOADING ||
    serviceStatus === AIServiceStatus.INITIALIZING
  const isCpuEngineNotAnalyzing =
    isCpuMode && serviceStatus !== AIServiceStatus.PROCESSING && !isCpuEngineStarting

  const isLocalEngineAnalyzing =
    currentAiServiceMode === 'local' &&
    isAdvancedAiEnabled &&
    !isCpuMode &&
    !isLocalEngineNotAnalyzing &&
    (isQueueActive || effectiveStatus === AIServiceStatus.PROCESSING)
  const prevLocalEngineAnalyzingRef = useRef(isLocalEngineAnalyzing)

  useEffect(() => {
    const wasAnalyzing = prevLocalEngineAnalyzingRef.current
    prevLocalEngineAnalyzingRef.current = isLocalEngineAnalyzing
    if (!wasAnalyzing && isLocalEngineAnalyzing) {
      useWemmRuntimeStore.getState().markLlmInteraction()
    }
  }, [isLocalEngineAnalyzing])

  // 当左侧展示影音增强活动覆盖层（serving / starting / swapping）时，同步轮询当前正在增强的具体视频文件，
  // 供右侧 FooterQueueStatusButton 展示文件名与分片进度，消除「左侧准备/运行中、右侧空闲 · 等待: 0」的视觉矛盾。
  const isWemmOverlayActive =
    activeFooterSlot.kind === 'wemm_overlay' &&
    (activeFooterSlot.state === 'serving' ||
      activeFooterSlot.state === 'starting' ||
      activeFooterSlot.state === 'swapping')
  const [avEnhanceProgress, setAvEnhanceProgress] = useState<FooterAvEnhanceProgress | null>(null)

  useEffect(() => {
    if (!isWemmOverlayActive) {
      // 切片切换瞬间 overlay 可能短暂离开 serving/swapping，延迟 1200ms 再清空，避免进度条卸载重挂闪烁回 0
      const clearTimer = setTimeout(() => {
        setAvEnhanceProgress(null)
      }, 1200)
      return () => clearTimeout(clearTimer)
    }
    let cancelled = false
    let timer: ReturnType<typeof setInterval> | null = null
    const poll = async () => {
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) return
      try {
        const api = (window as any).electronAPI?.avEnhance
        if (!api || typeof api.getActiveProgress !== 'function') return
        const res = await api.getActiveProgress()
        if (!cancelled && res && res.ok) {
          setAvEnhanceProgress(
            res.running
              ? {
                  running: true,
                  workspaceId: res.workspaceId,
                  currentWave: res.currentWave,
                  pendingCount: res.pendingCount,
                  current: res.current ?? null
                }
              : null
          )
        }
      } catch (err) {
        if (handleDeferredIpcSetupError(err, 'av-enhance-ipc')) {
          cancelled = true
          if (timer !== null) {
            clearInterval(timer)
            timer = null
          }
        }
      }
    }
    void poll()
    timer = setInterval(() => {
      void poll()
    }, 2000)
    return () => {
      cancelled = true
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
  }, [isWemmOverlayActive])

  // 最终展示状态：
  // 1) 影音增强单行热切换覆盖层生效时优先展示，不被基础AI引擎（Omni）覆盖；
  // 2) 高级AI引擎禁用时始终以基础AI引擎（Omni）状态为准（含分析中状态），
  //    杜绝在未开启云端/本地生成式模型时回落到 getFooterDisplay 误报「[云端] AI 分析进行中...」；
  // 3) 本地生成式引擎不可用（如未安装任何模型）或轻量CPU引擎未参与推理，但分析队列正在运行/预热时，
  //    同样归属检索式引擎（Omni）分析中。
  const finalAiServiceInfo = !hasGenerativeLlm
    ? omniAiServiceInfo
    : activeFooterSlot.kind === 'wemm_overlay'
      ? effectiveAiServiceInfo
      : (!isAdvancedAiEnabled && (isQueueActive || omniStatus !== null)) ||
          ((isLocalEngineNotAnalyzing || isCpuEngineNotAnalyzing) && isQueueActive)
        ? omniAiServiceInfo
        : effectiveAiServiceInfo

  const showLocalOffloadHint =
    hasGenerativeLlm &&
    activeFooterSlot.kind !== 'wemm_overlay' &&
    currentAiServiceMode === 'local' &&
    isAdvancedAiEnabled &&
    !isCpuMode &&
    Boolean(engineSnapshot?.connected)

  // 注：PRD-0043 后"非最佳可用引擎"警告归属引擎应用（firefly-ai-engine）Footer 展示，
  // desktop 不再显示该警告（PRD-0049：BEST_ACCELERATION 记忆服务已清退）。

  // 搜索期 WeMM 占卡降级通栏计算（单槽位优先级：error > 搜索期 WeMM 占卡降级 > EnvRecoveryBanner > 常规 AI 引导条）
  const showSearchWemmWaveDegradedBanner =
    isSearchActive &&
    !wemmDegradedBannerDismissed &&
    wemmSearchStatusState?.status?.degradationReason === 'wave_active'

  const wemmWaveTargetWorkspaceId = useMemo(() => {
    const raw = wemmSearchStatusState?.status?.waveWorkspaceId
    if (raw !== undefined && raw !== null) {
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed
      }
    }
    return currentWorkspaceDirectory?.id ?? undefined
  }, [wemmSearchStatusState?.status?.waveWorkspaceId, currentWorkspaceDirectory?.id])

  const activeFooterNoticeSlot = useMemo(() => {
    if (!hasGenerativeLlm) return null
    if (topAiNoticeBanner?.tone === 'error') return 'error' as const
    if (showSearchWemmWaveDegradedBanner) return 'wemm_wave_degraded' as const
    if (recoverableCount > 0 && currentWorkspaceDirectory?.id != null)
      return 'env_recovery' as const
    if (topAiNoticeBanner) return 'ai_notice' as const
    return null
  }, [
    hasGenerativeLlm,
    topAiNoticeBanner,
    showSearchWemmWaveDegradedBanner,
    recoverableCount,
    currentWorkspaceDirectory?.id
  ])

  return (
    <>
      {/* 单槽位统一通栏：error > 搜索期 WeMM 占卡降级 > EnvRecoveryBanner > 常规 AI 引导条 */}
      {activeFooterNoticeSlot === 'wemm_wave_degraded' && (
        <FooterNoticeBanner
          tone="amber"
          testId="search-wemm-wave-degraded-banner"
          message={t(
            '后台正在进行长视频深度理解，音画联合检索暂不可用（当前仅展示基础检索结果）。如需立即使用，建议前往手动停止。'
          )}
          actions={[
            {
              label: t('前往停止'),
              title: t('打开工作区设置并定位至长视频深度理解队列'),
              testId: 'search-wemm-wave-pause-cta',
              disabled: wemmWaveTargetWorkspaceId == null,
              onClick: e => {
                e.stopPropagation()
                if (wemmWaveTargetWorkspaceId == null) {
                  console.warn('[Footer] 无法定位影音深度增强队列：缺少有效 workspaceId')
                  return
                }
                void openWorkspaceSettings({
                  workspaceId: wemmWaveTargetWorkspaceId,
                  targetTab: 'pending_backfill:av_enhance'
                })
              }
            }
          ]}
          dismissTextTestId="search-wemm-wave-dismiss-text"
          closeButtonTestId="search-wemm-wave-close"
          onDismiss={dismissWemmDegradedBanner}
          className="border-t-0"
        />
      )}
      {activeFooterNoticeSlot === 'env_recovery' && currentWorkspaceDirectory?.id != null && (
        <EnvRecoveryBanner
          workspaceId={currentWorkspaceDirectory.id}
          nonVideoCount={recoverableNonVideoCount}
          pendingVideoCount={recoverablePendingVideoCount}
          onRefresh={() => void refreshRuntimeContext()}
          onOpenRecoveryQueue={handleOpenRecoveryQueue}
          className="border-t-0"
        />
      )}
      {(activeFooterNoticeSlot === 'error' || activeFooterNoticeSlot === 'ai_notice') &&
        topAiNoticeBanner && (
          <FooterNoticeBanner
            tone={topAiNoticeBanner.tone}
            testId={topAiNoticeBanner.testId}
            message={topAiNoticeBanner.message}
            actions={[
              {
                label: topAiNoticeBanner.actionLabel,
                title: topAiNoticeBanner.actionTitle,
                testId: topAiNoticeBanner.actionTestId,
                onClick: e => {
                  e.stopPropagation()
                  topAiNoticeBanner.onAction()
                }
              }
            ]}
            dismissTextTestId={topAiNoticeBanner.dismissTextTestId}
            dismissTextTitle={topAiNoticeBanner.dismissTextTitle}
            closeButtonTestId={topAiNoticeBanner.closeButtonTestId}
            onDismiss={topAiNoticeBanner.onDismiss}
            className="border-t-0"
          />
        )}
      <footer className="relative z-30 bg-[var(--surface-footer)] border-t border-[var(--surface-divider)] px-6 py-3 flex justify-between items-center text-xs text-foreground gap-2 overflow-x-clip">
        {/* 左侧AI状态区：严格单行展示，flex-1+min-w-0 允许在空间不足时省略收缩，防止撑破footer布局 */}
        <div className="flex-1 flex items-center gap-4 min-w-0 overflow-hidden">
          <div className="flex items-center space-x-6 min-w-0 overflow-hidden">
            <div className="flex items-center space-x-2 group min-w-0 overflow-hidden">
              <MaterialIcon
                icon={finalAiServiceInfo.icon}
                className={`${finalAiServiceInfo.color} ${finalAiServiceInfo.animate || ''} text-sm shrink-0`}
              />
              {/* min-w-0 允许内部文字单行省略截断 */}
              <div className="min-w-0 overflow-hidden">
                <div className="flex items-center gap-2 min-w-0 overflow-hidden">
                  {!hasGenerativeLlm ? (
                    <span
                      className={`${finalAiServiceInfo.color} text-xs text-left min-w-0 max-w-[min(480px,100%)] truncate i18n-truncate block`}
                      title={finalAiServiceInfo.text}
                    >
                      {finalAiServiceInfo.text}
                    </span>
                  ) : (
                    <button
                      className={`${
                        finalAiServiceInfo.color
                      } transition-all duration-200 hover:underline cursor-pointer text-xs text-left min-w-0 max-w-[min(480px,100%)] truncate i18n-truncate block`}
                      onClick={() => {
                        if (activeFooterSlot.kind === 'wemm_overlay') {
                          if (activeFooterSlot.state === 'error' && activeFooterSlot.slotId) {
                            useWemmRuntimeStore.getState().consumeSlotError(activeFooterSlot.slotId)
                          }
                          void openWorkspaceSettings({
                            workspaceId: currentWorkspaceDirectory?.id,
                            targetTab: 'pending_backfill:av_enhance'
                          })
                          return
                        }
                        openSettings(SettingsCategory.AI_ENGINE_CONFIG)
                      }}
                      title={finalAiServiceInfo.text}
                    >
                      {finalAiServiceInfo.text}
                    </button>
                  )}
                  {hasGenerativeLlm && (
                    <FooterOffloadHintBadge
                      isLocalMode={showLocalOffloadHint}
                      engineSnapshot={engineSnapshot}
                    />
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 右侧按钮组：shrink-0 防止被左侧内容挤压换行 */}
        <div className="flex items-center shrink-0">
          <FooterQueueStatusButton
            analyzing={analyzing}
            waiting={waiting}
            isPaused={isPaused}
            isQueueRunning={isQueueRunning}
            lifecyclePhase={lifecyclePhase}
            warmupHintCode={warmupHintCode}
            videoBackfill={videoBackfill}
            avEnhance={avEnhanceProgress}
            runningWorkspace={runningWorkspace}
            currentWorkspaceDirectory={currentWorkspaceDirectory}
            workspaceDirectories={workspaceDirectories}
            globalAnalysisMode={config?.analysisMode}
            resolveEffectiveAnalysisMode={resolveEffectiveAnalysisMode}
            onToggleQueue={toggleQueue}
          />
          <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
          {hasPendingBackfill && (
            <>
              <FooterPendingBackfillTicker
                currentWorkspace={currentWorkspaceDirectory}
                runtimeSnapshot={runtimeSnapshot}
                isQueueRunning={isQueueRunning}
                onOpenPendingBackfill={targetTab => {
                  void openWorkspaceSettings({
                    workspaceId: currentWorkspaceDirectory?.id,
                    targetTab
                  })
                }}
              />
              <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
              <FooterWemmServiceTicker
                currentWorkspace={currentWorkspaceDirectory}
                onOpenPendingBackfill={() => {
                  void openWorkspaceSettings({
                    workspaceId: currentWorkspaceDirectory?.id,
                    targetTab: 'pending_backfill'
                  })
                }}
              />
              <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
              <FooterConfigTicker
                currentWorkspace={currentWorkspaceDirectory}
                runtimeSnapshot={runtimeSnapshot}
                fallbackAnalysisMode={displayAnalysisMode}
                onOpenConfigAudit={targetTab => {
                  void openWorkspaceSettings({
                    workspaceId: currentWorkspaceDirectory?.id,
                    targetTab
                  })
                }}
              />
              <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
              <EnergyTransparencyBadge />
              <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
            </>
          )}
          <button
            type="button"
            data-testid="footer-version-button"
            title={hasGenerativeLlm ? t('关于萤核') : t('关于萤核千寻')}
            onClick={() => setIsAboutOpen(true)}
            className="text-xs text-muted-foreground opacity-50 hover:opacity-100 hover:text-foreground transition-opacity pr-2 cursor-pointer"
          >
            v{__APP_VERSION__}
          </button>
          {hasPluginCenter && <FooterPluginInstallStatus />}
          <FooterUpdateStatus nextVersion={nextVersion} activeRegion={regionState.activeRegion} />
        </div>
      </footer>
      {isAboutOpen && <AboutDialog open={isAboutOpen} onOpenChange={setIsAboutOpen} />}
    </>
  )
}
