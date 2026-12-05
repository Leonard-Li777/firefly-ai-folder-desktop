import {
  AIServiceStatus,
  HardwareInfo,
  SettingsCategory,
  parseWorkspaceConfig
} from '@firefly/types'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/renderer/components/ui/dialog'
import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react'

import { Button } from '@/renderer/components/ui/button'
import { MaterialIcon } from '@/renderer/lib/utils'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { openExternalLink } from '@/renderer/lib/external-link'
import { getOfficialSiteOrigin } from '@/renderer/lib/marketing-link'
import { useAppRegion } from '@/renderer/lib/app-region'
import { useAIServiceError, useAIServiceStatus } from '@/renderer/stores/ai-service-store'
import { useAnalysisQueueStore } from '@/renderer/stores/analysis-queue-store'
import { useConfigStore } from '@/renderer/stores/config-store'
import { useShallow } from 'zustand/react/shallow'
import { useModelStore } from '@/renderer/stores/model-store'
import { useEngineStore, type EngineSetupStateUI } from '@/renderer/stores/engine-store'
import { resolveFooterEnginePresentation } from '@/renderer/lib/footer-engine-state'
import { useSettingsStore } from '@/renderer/stores/settings-store'
import { useVirtualDirectoryStore } from '@/renderer/stores/virtual-directory-store'
import { useAnalyzedDirectoryStore } from '@/renderer/stores/analyzed-directory-store'
import { useWorkspaceRuntimeContext } from '@/renderer/stores/workspace-runtime-context-store'
import { useLlmGatewaySnapshot } from '@/renderer/hooks/useLlmGatewaySnapshot'
import { EnvRecoveryBanner } from './EnvRecoveryBanner'
import { toast } from '@/renderer/components/common/Toast'
import { compareVersions, LogCategory, logger, ErrorNormalizer } from '@firefly/shared'
import { PersistentTooltip } from '@/renderer/components/common/PersistentTooltip'
import { EnergyTransparencyBadge } from '@/renderer/components/common/EnergyTransparencyBadge'
import { FooterConfigTicker } from '@/renderer/components/common/FooterConfigTicker'

import { getStageLabel } from '@/renderer/components/analysis/AnalysisQueueContent'

/**
 * 构建时注入的环境标识原始值（"区域 - 环境 - 分支"）
 * 使用 typeof 守卫：配置变更后 dev server 未重启时 define 未注入，
 * 裸标识符会抛 ReferenceError，typeof 检查则安全返回空串
 */
const DEV_BUILD_LABEL_RAW: string = typeof __BUILD_LABEL__ !== 'undefined' ? __BUILD_LABEL__ : ''

/**
 * 将构建时注入的 __BUILD_LABEL__ 映射为本地化显示文案
 * 例如 "INTL - development - pay" → "国际版 - 开发 - pay"
 *
 * t() 是构建期字符串提取宏，只接受静态字符串字面量、不支持运行时变量，
 * 因此 region/env 映射不能写成 t(查表结果)，必须在组件作用域内用静态 t('...') 逐条返回。
 */
function getDevBuildLabel(t: (s: string) => string): string {
  const parts = (DEV_BUILD_LABEL_RAW || '').split(' - ')
  if (parts.length < 3) return DEV_BUILD_LABEL_RAW
  // 区域 → 本地化显示名
  const regionLabels: Record<string, string> = { CN: t('国内版'), INTL: t('国际版') }
  // 构建环境 → 本地化显示名
  const envLabels: Record<string, string> = {
    development: t('开发'),
    canary: t('灰度'),
    production: t('生产')
  }
  const region = regionLabels[parts[0]] || parts[0]
  const env = envLabels[parts[1]] || parts[1]
  const branch = parts.slice(2).join(' - ')
  return `${region} - ${env} - ${branch}`
}

/**
 * stage2 进度条目标值：非简单模式下，把视频切片完成比例（done/total）线性映射进
 * 进度条的 [0.01, 0.25] 区间，使 Footer 在长视频 stage2 内部随切片平滑推进，
 * 而非卡死在阶段起始的固定值；无切片信息时回退到阶段起始值。
 * 背景：stage2 耗时是其它 stage 的数倍，切片多时原来一直停在 0.25 不动。
 */
function stage2BarTarget(isSimpleMode: boolean, done?: number, total?: number): number {
  if (isSimpleMode) return 0.98
  const min = 0.01
  const max = 0.25
  if (typeof done !== 'number' || typeof total !== 'number' || total <= 0 || done <= 0) {
    return min
  }
  const ratio = Math.max(0, Math.min(1, done / total))
  return min + (max - min) * ratio
}

/**
 * 过滤底层工程术语与英文堆栈串，杜绝将 GGUF / llama-server / ONNX 等技术黑话透传到 Footer
 */
function hasTechnicalJargon(text: string): boolean {
  return /\b(?:GGUF|llama-server|ONNX\w*|Error|Exception|Errno|ECONN\w*|ETIMEDOUT|panic|stack backtrace)\b/i.test(
    text
  )
}

function pickFriendlyErrorText(
  normalized: ReturnType<typeof ErrorNormalizer.normalize>,
  completeInfo: ReturnType<typeof ErrorNormalizer.getCompleteErrorInfo>
): string | null {
  const isKnownType = Boolean(normalized.code) && normalized.code !== 'UNKNOWN_ERROR'
  const rawDetails = typeof normalized.details === 'string' ? normalized.details.trim() : ''
  const hasReadableChineseMessage =
    rawDetails.length > 0 && /[\u4e00-\u9fa5]/.test(rawDetails) && !hasTechnicalJargon(rawDetails)
  const msg =
    (isKnownType ? completeInfo.userMessage : null) ||
    (hasReadableChineseMessage ? rawDetails : null) ||
    completeInfo.userMessage
  return typeof msg === 'string' && msg.trim() ? msg.trim() : null
}

/**
 * 应用底部状态栏组件
 */
export function Footer() {
  const regionState = useAppRegion()
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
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
          number | undefined,
        videoTotalSlices: (item.analysisStats as any)?.video_total_slices as number | undefined
      }
    })
  )
  const waiting = useAnalysisQueueStore(
    s => s.snapshot?.items?.filter(i => i.status === 'pending').length || 0
  )
  const videoBackfill = useAnalysisQueueStore(s => s.snapshot?.videoBackfill)
  const config = useConfigStore(s => s.config)
  const openSettings = useSettingsStore(s => s.openSettings)
  const openWorkspaceSettings = useSettingsStore(s => s.openWorkspaceSettings)
  const [showUpdateModal, setShowUpdateModal] = useState(false)
  const { capabilities } = useAIServiceStatus()
  const [hardwareInfo, setHardwareInfo] = useState<HardwareInfo | null>(null)
  const [licenseType, setLicenseType] = useState<string | null>(null)

  // 是否开启高级AI引擎（AI_SERVICE_MODE）：disabled / none = 仅基础AI引擎（Omni）生效
  const rawAiServiceMode = (config as any)?.AI_SERVICE_MODE
  const isAdvancedAiEnabled = rawAiServiceMode !== 'disabled' && rawAiServiceMode !== 'none'
  const currentAiServiceMode = rawAiServiceMode || modelMode || 'local'
  const isCpuMode = currentAiServiceMode === 'cpu' || modelMode === 'cpu'

  // Tier 2 引擎在线状态（PRD-0043 下载引导流）：共用 useEngineStore 统一快照与广播订阅
  const engineSnapshot = useEngineStore(s => s.snapshot)
  useEffect(() => {
    const unsub = useEngineStore.getState().subscribe()
    return () => unsub?.()
  }, [])
  const engineOnline = engineSnapshot ? !!engineSnapshot.connected : null

  // 用户点击「知道了」后持久化收起所有复杂引导提示，仅保留极简「生成式AI引擎未启动」
  const [engineGuideDismissed, setEngineGuideDismissed] = useState<boolean>(() => {
    try {
      return (
        typeof window !== 'undefined' &&
        window.localStorage.getItem('firefly.footer.engineGuideDismissed') === '1'
      )
    } catch {
      return false
    }
  })

  const handleDismissEngineGuide = () => {
    setEngineGuideDismissed(true)
    try {
      window.localStorage.setItem('firefly.footer.engineGuideDismissed', '1')
    } catch {
      // 忽略本地存储异常，保证当前会话立即收起
    }
  }

  // 大模型统一网关快照状态，用于精准驱动轻量CPU引擎状态
  // TM-W2 / J-02：废除原 3s 周期轮询，改为共享 push 订阅（与引擎设置页共用一条
  // 订阅与一个受控退避兜底控制器）；仅启动未就绪 / 断连窗口兜底拉取，就绪后停表。
  const { snapshot: llmSnapshot } = useLlmGatewaySnapshot()

  /**
   * 引导条点击链路（PRD-0043）：
   * 1. openSettings：即刻打开 desktop 的 AI 引擎配置设置页
   * 2. openUI({panel:'models'})：深链直达引擎模型列表页（openUI 内部已包含平稳拉起与就绪等待）
   */
  const handleEngineGuideClick = async () => {
    openSettings(SettingsCategory.AI_ENGINE_CONFIG)
    const bridge = (window as any).electronAPI?.engineBridge
    if (bridge?.openUI) {
      await bridge.openUI({ panel: 'models' }).catch(() => {})
    } else if (bridge?.start) {
      await bridge.start().catch(() => {})
    }
  }

  // 统一归一化错误文案与结构化错误码：
  // 无论 candidate 是含泛化码（SERVER_START_FAILED）的对象还是纯字符串，都先经 ErrorNormalizer 细化，
  // 确保 effectiveErrorCode 与 errorMessageDisplay 同源，杜绝 offline 态红字穿透或术语泄露。
  const { errorMessageDisplay, effectiveErrorCode } = useMemo(() => {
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
  const setCurrentWorkspaceDirectory = useVirtualDirectoryStore(s => s.setCurrentWorkspaceDirectory)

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
    if (!analyzing?.workspaceId) return null
    return workspaceDirectories.find(w => w.id === analyzing.workspaceId) || null
  }, [workspaceDirectories, analyzing?.workspaceId])

  const [displayedProgress, setDisplayedProgress] = useState(0)
  const [animScale, setAnimScale] = useState(0)
  const [enableTransition, setEnableTransition] = useState(true)
  const [displayItem, setDisplayItem] = useState<{
    id: number
    name: string
    workspaceName?: string
    workspaceId?: number
    stage?: number
  } | null>(null)

  const lastIdRef = useRef<number | null>(null)

  useEffect(() => {
    if (isPaused) {
      // 队列已暂停：立即清理展示状态与进度条，不走 100% 完成过渡动画
      if (lastIdRef.current !== null || displayItem !== null) {
        lastIdRef.current = null
        setDisplayItem(null)
        setEnableTransition(false)
        setDisplayedProgress(0)
        setAnimScale(0)
      }
      return
    }
    if (analyzing) {
      const progress = analyzing.progress || 0
      const isNewItem = analyzing.id !== lastIdRef.current
      setDisplayedProgress(progress)

      if (isNewItem) {
        lastIdRef.current = analyzing.id
        setDisplayItem({
          id: analyzing.id,
          name: analyzing.name,
          workspaceName: runningWorkspace?.name,
          workspaceId: analyzing.workspaceId,
          stage: analyzing.stage
        })

        // 新文件进入：先瞬时设置该阶段的物理起始点（禁用过渡，消除上个文件的100%残影）
        // 使用当前正在分析的工作区有效模式，消除全局 config.analysisMode 旁路
        const mode = resolveEffectiveAnalysisMode(runningWorkspace?.workspace_config)
        const isSimpleMode = mode === 'simple' || mode === 'sample'
        const isQuickMode = mode === 'quick_name'

        const initialScale =
          analyzing.stage === 4
            ? isQuickMode
              ? 0.25
              : 0.55
            : analyzing.stage === 3
              ? isQuickMode
                ? 0.25
                : 0.2
              : analyzing.stage === 2
                ? 0.01
                : 0
        setEnableTransition(false)
        setAnimScale(initialScale)

        // 下一微任务开启缓动，向阶段目标平滑逼近
        const rAF = requestAnimationFrame(() => {
          setEnableTransition(true)
          const target =
            analyzing.stage === 4
              ? 0.94
              : analyzing.stage === 3
                ? isQuickMode
                  ? 0.94
                  : 0.55
                : analyzing.stage === 2
                  ? stage2BarTarget(
                      isSimpleMode,
                      analyzing.videoCompletedSlices,
                      analyzing.videoTotalSlices
                    )
                  : 0.01
          setAnimScale(target)
        })
        return () => cancelAnimationFrame(rAF)
      } else {
        if (
          displayItem &&
          (displayItem.stage !== analyzing.stage ||
            (runningWorkspace?.name && !displayItem.workspaceName))
        ) {
          setDisplayItem(prev =>
            prev
              ? {
                  ...prev,
                  stage: analyzing.stage,
                  workspaceName: runningWorkspace?.name || prev.workspaceName
                }
              : null
          )
        }

        // 同一文件的阶段推进
        setEnableTransition(true)
        const mode = config?.analysisMode
        const isSimpleMode = mode === 'simple' || mode === 'sample'
        const isQuickMode = mode === 'quick_name'

        if (analyzing.stage === 4) {
          setAnimScale(0.94)
        } else if (analyzing.stage === 3) {
          setAnimScale(isQuickMode ? 0.94 : 0.55)
        } else if (analyzing.stage === 2) {
          // 视频切片进度映射进 stage2 区间，使 Footer 随切片平滑推进而非卡死在 0.25
          setAnimScale(
            stage2BarTarget(
              isSimpleMode,
              analyzing.videoCompletedSlices,
              analyzing.videoTotalSlices
            )
          )
        } else {
          setAnimScale(0.01)
        }
      }
    } else if (lastIdRef.current !== null) {
      // 任务在后端已结束，显示 100% 并在短暂展示后彻底清空
      setDisplayedProgress(100)
      setEnableTransition(true)
      setAnimScale(1)
      const timer = setTimeout(() => {
        const currentSnap = useAnalysisQueueStore.getState().snapshot
        const currentAnalyzing =
          currentSnap.currentAnalyzingItem &&
          currentSnap.currentAnalyzingItem.status === 'analyzing'
            ? currentSnap.currentAnalyzingItem
            : null
        if (
          currentSnap.status === 'paused' ||
          (!currentAnalyzing && !currentSnap.items.find(i => i.status === 'analyzing'))
        ) {
          setDisplayItem(null)
          lastIdRef.current = null
          setDisplayedProgress(0)
          setAnimScale(0)
        }
      }, 800)
      return () => clearTimeout(timer)
    }
  }, [
    isPaused,
    analyzing?.progress,
    analyzing?.id,
    analyzing?.stage,
    // 视频切片进度变化需触发重算，让 Footer 在 stage2 内部随切片平滑推进（而非卡死在阶段起始值）
    analyzing?.videoCompletedSlices,
    analyzing?.videoTotalSlices,
    analyzing === null,
    runningWorkspace?.name
  ])

  useEffect(() => {
    if (window.electronAPI) {
      if (typeof window.electronAPI.getHardwareInfo === 'function') {
        window.electronAPI.getHardwareInfo().then(setHardwareInfo)
      }

      if (window.electronAPI.license?.getStatus) {
        window.electronAPI.license.getStatus().then((result: any) => {
          setLicenseType(result.type || null)
        })
      }
    }
  }, [])

  // 服务切换/初始化等过渡状态：此期间模型信息可能仍是旧模型，不应展示推荐提示
  const isModelTransitioning =
    serviceStatus === AIServiceStatus.RESTARTING ||
    serviceStatus === AIServiceStatus.INITIALIZING ||
    serviceStatus === AIServiceStatus.LOADING ||
    serviceStatus === AIServiceStatus.CONNECTING ||
    serviceStatus === AIServiceStatus.STOPPED ||
    serviceStatus === AIServiceStatus.PENDING ||
    serviceStatus === AIServiceStatus.CONFIGURING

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

  // 控制推荐提示的显示，每次启动时显示，超过1分钟自动隐藏
  const [showRecommendation, setShowRecommendation] = useState(false)

  useEffect(() => {
    if (shouldShowRecommendation) {
      setShowRecommendation(true)
      // 1分钟后自动隐藏
      const timer = setTimeout(
        () => {
          setShowRecommendation(false)
        },
        20 * 60 * 1000
      )
      return () => clearTimeout(timer)
    } else {
      setShowRecommendation(false)
    }
  }, [shouldShowRecommendation])

  const currentVersion = __APP_VERSION__
  // 同时检查小写和大写，以防同步映射逻辑由于某种原因没能正确应用
  const nextVersion = config?.nextVersion || (config as any)?.NEXT_VERSION

  // 订阅主进程自动更新状态，在 Footer 右下角常驻展示下载进度与「立即重启更新」入口
  const [appUpdateState, setAppUpdateState] = useState<{
    status: string
    latestVersion: string | null
    progress: { percent: number } | null
  } | null>(null)

  useEffect(() => {
    if (!window.electronAPI?.update) return
    let active = true
    window.electronAPI.update
      .getState()
      .then(state => {
        if (active && state) setAppUpdateState(state)
      })
      .catch(err => {
        console.warn('[Footer] 获取自动更新状态失败:', err)
      })
    const unsubscribe = window.electronAPI.update.onStatusChanged(state => {
      if (active) setAppUpdateState(state)
    })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  // 检查是否有新版本 (nextVersion > currentVersion)
  const hasUpdate = !!(
    nextVersion &&
    nextVersion.version &&
    compareVersions(nextVersion.version, currentVersion) === 1
  )

  // 渲染右下角常驻更新状态（避免 JSX 嵌套三元表达式）
  const renderUpdateStatus = () => {
    if (appUpdateState?.status === 'downloading') {
      return (
        <span
          className="flex items-center gap-1.5 px-2.5 py-0.5 bg-blue-500/10 text-blue-600 dark:text-blue-400 rounded-full border border-blue-500/20 text-xs font-medium"
          title={
            appUpdateState.latestVersion
              ? t('正在后台下载新版本 v{version}', { version: appUpdateState.latestVersion })
              : t('正在后台下载新版本')
          }
        >
          <MaterialIcon icon="downloading" className="text-sm animate-pulse" />
          <span>
            {t('下载更新中{percent}%', {
              percent: Math.round(appUpdateState.progress?.percent ?? 0)
            })}
          </span>
        </span>
      )
    }

    if (appUpdateState?.status === 'downloaded' || appUpdateState?.status === 'installing') {
      const isInstalling = appUpdateState.status === 'installing'
      return (
        <button
          onClick={() => {
            if (!isInstalling) {
              void window.electronAPI?.update?.quitAndInstall().catch(err => {
                console.warn('[Footer] 触发重启安装失败:', err)
              })
            }
          }}
          disabled={isInstalling}
          className="flex items-center gap-1.5 px-2.5 py-0.5 bg-primary/15 hover:bg-primary/25 text-primary rounded-full transition-colors border border-primary/30 text-xs font-medium cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
        >
          <MaterialIcon
            icon={isInstalling ? 'sync' : 'restart_alt'}
            className={`text-sm ${isInstalling ? 'animate-spin' : ''}`}
          />
          <span>{isInstalling ? t('正在准备安装...') : t('立即重启更新')}</span>
        </button>
      )
    }

    if (hasUpdate) {
      return (
        <button
          onClick={() => setShowUpdateModal(true)}
          className="flex items-center gap-1.5 px-3 py-1 bg-blue-500/10 hover:bg-blue-500/20 text-blue-500 rounded-full transition-all duration-300 animate-pulse border border-blue-500/20 group cursor-pointer"
        >
          <span className="relative flex h-2 w-2">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
            <span className="relative inline-flex rounded-full h-2 w-2 bg-blue-500"></span>
          </span>
          <span className="font-medium">
            ⚡️ {t('发现新版本 v{version}', { version: nextVersion.version })}
          </span>
        </button>
      )
    }

    return null
  }

  function getFooterDisplay(status: AIServiceStatus) {
    if (isCpuMode) {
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
    const backendLabel = effectiveModelMode === 'local' && activeBackend ? ` ${activeBackend}` : ''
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

      case AIServiceStatus.ERROR:
        const safeErrorStr =
          typeof lastError === 'string'
            ? lastError
            : (lastError as any)?.message ||
              (lastError as any)?.details ||
              (error
                ? ErrorNormalizer.normalize(
                    error,
                    (error.code || (error as any).type) as any,
                    'Footer'
                  ).message
                : '') ||
              t('未知错误')
        return {
          text: t('{modelInfo} 服务异常: {error}', {
            modelInfo,
            error: safeErrorStr
          }),
          icon: 'error_outline',
          color: 'text-red-500'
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
  const prevQueueAnalyzingRef = useRef(isQueueAnalyzing)

  // 当分析队列从「分析中」落回「空闲」时，若本地引擎快照仍停在 processing，立即拉取一次实时快照，
  // 防止 SSE 尾帧延迟或丢帧导致 Footer 长时间停留在「AI 分析进行中...」
  useEffect(() => {
    const wasAnalyzing = prevQueueAnalyzingRef.current
    prevQueueAnalyzingRef.current = isQueueAnalyzing
    if (
      wasAnalyzing &&
      !isQueueAnalyzing &&
      !isCpuMode &&
      isAdvancedAiEnabled &&
      currentAiServiceMode === 'local' &&
      engineSnapshot?.raw?.status === 'processing'
    ) {
      void useEngineStore.getState().load({ recordFailure: false })
    }
  }, [
    isQueueAnalyzing,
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

    // 队列正在分析或预热中：优先展示进行中
    if (isQueueAnalyzing || lifecyclePhase === 'warming_up') {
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
        // 引擎已连接但 AI 推理服务未启动（status: "stopped"）
        return AIServiceStatus.STOPPED
      }
    }

    if (serviceStatus === AIServiceStatus.PROCESSING) {
      return AIServiceStatus.PROCESSING
    }
    return serviceStatus
  }, [
    isQueueAnalyzing,
    lifecyclePhase,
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
  const derivedSetupState: EngineSetupStateUI | null = useMemo(() => {
    if (!engineSnapshot) return null
    if (engineSnapshot.setupState) return engineSnapshot.setupState
    if (engineSnapshot.available === false) return 'needs_binary'
    if (!engineSnapshot.connected) return 'offline'
    if (engineSnapshot.hasInstalledEngines === false) return 'needs_backend'
    if (engineSnapshot.modelCount === 0) return 'needs_model'
    return 'ready'
  }, [engineSnapshot])

  const engineReportedError = Boolean(
    engineSnapshot?.connected && engineSnapshot?.raw?.status === 'error'
  )

  // 纯函数统一裁决：首次安装/配置引导、探活防闪烁、初始化缺失错误抑制与次级单槽位互斥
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
        showRecommendation,
        engineGuideDismissed,
        setupState: derivedSetupState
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
      showRecommendation,
      engineGuideDismissed,
      derivedSetupState
    ]
  )

  const { isProbing, guideVariant, showEnableEngineCta, secondaryBanner } = enginePresentation

  const effectiveAiServiceInfo = isProbing
    ? {
        text: t('AI 服务未就绪'),
        icon: 'radio_button_unchecked',
        color: 'text-gray-400'
      }
    : guideVariant === 'install_engine'
      ? {
          text: t('未安装生成式引擎'),
          icon: 'stop_circle',
          color: engineGuideDismissed ? 'text-gray-400' : 'text-muted-foreground'
        }
      : guideVariant === 'setup_model'
        ? {
            text: t('生成式引擎待配置'),
            icon: 'stop_circle',
            color: engineGuideDismissed ? 'text-gray-400' : 'text-muted-foreground'
          }
        : guideVariant === 'engine_offline'
          ? {
              text: t('生成式引擎未启动'),
              icon: 'radio_button_unchecked',
              color: engineGuideDismissed ? 'text-gray-400' : 'text-muted-foreground'
            }
          : aiServiceInfo

  // 次级提示单槽位渲染器：严格按 secondaryBanner 枚举互斥输出，物理杜绝多行堆叠
  const renderSecondaryBanner = () => {
    switch (secondaryBanner) {
      case 'error':
        return (
          <div className="mt-0.5 min-w-0 max-w-[min(480px,100%)] block">
            <PersistentTooltip
              id={`ai_footer_error_${isCpuMode ? 'cpu' : error?.code || (error as any)?.type || 'general'}`}
              content={t('AI服务出现异常，点击查看详情与修复方案')}
              position="top"
              visible={true}
              triggerClassName="max-w-full min-w-0"
            >
              <button
                className="text-xs leading-tight text-red-500 font-medium transition-all duration-200 hover:underline cursor-pointer flex items-center gap-1 text-left min-w-0 max-w-full"
                onClick={() =>
                  isCpuMode ? openSettings(SettingsCategory.AI_ENGINE_CONFIG) : openErrorDialog()
                }
                title={t('点击查看AI服务错误详情')}
              >
                <MaterialIcon icon="error_outline" className="text-xs shrink-0 animate-pulse" />
                <span className="min-w-0 truncate">
                  {finalErrorMessage}，{t('点击查看原因')}
                </span>
              </button>
            </PersistentTooltip>
          </div>
        )
      case 'recommendation':
        return (
          <button
            className="text-xs leading-tight text-red-500/90 font-medium transition-all duration-200 hover:underline cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
            onClick={() => openSettings(SettingsCategory.AI_ENGINE_CONFIG)}
            title={t('检测到您有高性能显卡，请切换更聪明的AI模型，立即设置')}
          >
            {t('检测到您有高性能显卡，请切换更聪明的AI模型，立即设置')}
          </button>
        )
      case 'first_run_guide':
        if (guideVariant === 'install_engine') {
          return (
            <button
              data-testid="engine-initial-setup-bar"
              className="text-[11px] leading-tight text-muted-foreground/80 hover:text-foreground hover:underline transition-colors cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
              onClick={() => openSettings(SettingsCategory.AI_ENGINE_CONFIG)}
              title={t('当前已内置基础智能整理，安装生成式引擎可进一步提升识别与整理效果')}
            >
              {t('当前已内置基础智能整理，安装生成式引擎可进一步提升识别与整理效果')}
            </button>
          )
        }
        if (guideVariant === 'setup_model') {
          return (
            <button
              data-testid="engine-initial-setup-bar"
              className="text-[11px] leading-tight text-muted-foreground/80 hover:text-foreground hover:underline transition-colors cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
              onClick={() => openSettings(SettingsCategory.AI_ENGINE_CONFIG)}
              title={t('可选增强功能：下载模型后可获得更精准的内容理解与智能整理体验')}
            >
              {t('可选增强功能：下载模型后可获得更精准的内容理解与智能整理体验')}
            </button>
          )
        }
        return (
          <button
            data-testid="engine-guide-bar"
            className="text-[11px] leading-tight text-muted-foreground/80 hover:text-foreground hover:underline transition-colors cursor-pointer text-left block min-w-0 truncate max-w-[min(480px,100%)]"
            onClick={handleEngineGuideClick}
            title={t('当前使用内置基础引擎，启用生成式引擎可进一步增强分析效果')}
          >
            {t('当前使用内置基础引擎，启用生成式引擎可进一步增强分析效果')}
          </button>
        )
      default:
        return null
    }
  }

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
    if (isQueueAnalyzing || lifecyclePhase === 'warming_up') {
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
  }, [isQueueAnalyzing, lifecyclePhase, omniStatus, activeLanguage])

  // 最终展示状态：高级AI引擎禁用时始终以基础AI引擎（Omni）状态为准（含分析中状态），
  // 杜绝在未开启云端/本地生成式模型时回落到 getFooterDisplay 误报「[云端] AI 分析进行中...」。
  const finalAiServiceInfo =
    !isAdvancedAiEnabled &&
    (isQueueAnalyzing || lifecyclePhase === 'warming_up' || omniStatus !== null)
      ? omniAiServiceInfo
      : effectiveAiServiceInfo

  // 注：PRD-0043 后"非最佳可用引擎"警告归属引擎应用（firefly-ai-engine）Footer 展示，
  // desktop 不再显示该警告（PRD-0049：BEST_ACCELERATION 记忆服务已清退）。

  // Spec §3.2：严格在主队列 displayItem（含 800ms 完成态滞留）彻底清空且未暂停时切入后台视频补全态，
  // 使用独立 backfillScale + 0.4s 缓动，避免与主队列 animScale / 800ms 定时器冲突闪烁。
  const backfillCurrent =
    !displayItem && !analyzing && !isPaused && videoBackfill?.running && videoBackfill.current
      ? videoBackfill.current
      : undefined
  const backfillScale = backfillCurrent
    ? backfillCurrent.targetSlices > 0
      ? Math.max(0.01, Math.min(0.98, backfillCurrent.progressPct / 100))
      : 0.01
    : 0

  const handleQueueButtonClick = async () => {
    try {
      const targetWsId = displayItem?.workspaceId ?? backfillCurrent?.workspaceId
      const targetWs =
        runningWorkspace ||
        (targetWsId != null
          ? workspaceDirectories.find(w => Number(w.id) === Number(targetWsId))
          : undefined)
      if (targetWsId && targetWs && currentWorkspaceDirectory?.id !== targetWsId) {
        if (typeof window.electronAPI?.setCurrentWorkspaceDirectory === 'function') {
          await window.electronAPI.setCurrentWorkspaceDirectory(targetWs.path)
        }
        useVirtualDirectoryStore.getState().setCurrentWorkspaceDirectory(targetWs)
        useAnalyzedDirectoryStore.getState().setCurrentWorkspaceDirectory(targetWs)
        window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
      }
    } catch (e) {
      logger.error(LogCategory.RENDERER, '分析队列按钮：切换工作区失败', e)
    }
    toggleQueue()
  }

  return (
    <>
      {/* 待补全通栏横幅：独立一行，渲染在 Footer 上方（区别于 footer 内部行内状态） */}
      {recoverableCount > 0 && currentWorkspaceDirectory?.id != null && (
        <EnvRecoveryBanner
          workspaceId={currentWorkspaceDirectory.id}
          nonVideoCount={recoverableNonVideoCount}
          pendingVideoCount={recoverablePendingVideoCount}
          onRefresh={() => void refreshRuntimeContext()}
          onOpenRecoveryQueue={handleOpenRecoveryQueue}
          className="border-t-0"
        />
      )}
      <footer className="relative z-30 bg-[var(--surface-footer)] border-t border-[var(--surface-divider)] px-6 py-3 flex justify-between items-center text-xs text-foreground gap-2 overflow-x-clip">
        {/* 左侧AI状态区：flex-1+min-w-0 允许在空间不足时单行省略收缩，防止撑破footer布局 */}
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
                  <button
                    className={`${
                      finalAiServiceInfo.color
                    } transition-all duration-200 hover:underline cursor-pointer text-xs text-left min-w-0 max-w-[min(480px,100%)] truncate i18n-truncate block`}
                    onClick={() => openSettings(SettingsCategory.AI_ENGINE_CONFIG)}
                    title={finalAiServiceInfo.text}
                  >
                    {finalAiServiceInfo.text}
                  </button>
                  {showEnableEngineCta && (
                    <>
                      <button
                        data-testid="footer-enable-engine-cta"
                        className="i18n-expand-fit text-xs font-medium text-primary/85 hover:text-primary hover:underline transition-colors cursor-pointer"
                        onClick={() =>
                          guideVariant === 'engine_offline'
                            ? void handleEngineGuideClick()
                            : openSettings(SettingsCategory.AI_ENGINE_CONFIG)
                        }
                        title={
                          guideVariant === 'install_engine'
                            ? t('安装生成式引擎后可获得更精准的内容理解与智能整理体验')
                            : t('可选项：启用后可获得更精准的内容理解与智能整理体验')
                        }
                      >
                        {guideVariant === 'install_engine' ? t('立即安装') : t('立即启用')}
                      </button>
                      <button
                        data-testid="footer-dismiss-engine-guide"
                        className="i18n-expand-fit shrink-0 whitespace-nowrap min-w-0 text-[11px] text-muted-foreground/70 hover:text-foreground transition-colors cursor-pointer"
                        onClick={handleDismissEngineGuide}
                        title={t('收起提示，仅保留精简状态')}
                      >
                        {t('知道了')}
                      </button>
                    </>
                  )}
                </div>
                {/* min-w-0 保护：次级提示行在西文语种下可能很长，需允许截断而非撑破footer */}
                <div className="min-w-0 max-w-full" data-testid="footer-secondary-banner-slot">
                  {renderSecondaryBanner()}
                </div>
              </div>
            </div>
          </div>
        </div>
        <Dialog open={showUpdateModal} onOpenChange={setShowUpdateModal}>
          <DialogContent className="max-w-[650px] w-full">
            <DialogHeader className="text-foreground/80">
              <DialogTitle className="flex items-center gap-2">
                <MaterialIcon icon="update" className="text-blue-500" />
                {t('萤核智能文件夹 - 更新日志')}
              </DialogTitle>
              <DialogDescription>
                {t('最新版本: v{version}', { version: nextVersion?.version })}
              </DialogDescription>
            </DialogHeader>

            <div className="py-4">
              <div className="rounded-md border p-4 bg-muted/30 text-sm">
                <ul className="space-y-2 list-disc pl-4 text-foreground/80">
                  {nextVersion?.releaseNotes?.map((note: string, index: number) => (
                    <li key={index} className="leading-relaxed">
                      {note}
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            <DialogFooter className="flex gap-2 sm:justify-end">
              <Button
                variant="ghost"
                onClick={() => setShowUpdateModal(false)}
                className="text-foreground/80"
              >
                {t('稍后再说')}
              </Button>
              <Button
                className="bg-blue-600 hover:bg-blue-700 text-white"
                onClick={() => {
                  openExternalLink(`${getOfficialSiteOrigin(regionState.activeRegion)}/download`, {
                    errorTitle: t('无法打开下载页面')
                  })
                  setShowUpdateModal(false)
                }}
              >
                <MaterialIcon icon="download" className="mr-2 h-4 w-4" />
                {t('去官网下载新版')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 右侧按钮组：shrink-0 防止被左侧内容挤压换行 */}
        <div className="flex items-center shrink-0">
          <button
            className="relative overflow-hidden rounded-lg px-2.5 py-1 text-xs font-medium cursor-pointer transition-all border border-border/60 bg-muted/30 hover:bg-muted/60 hover:border-primary/40 dark:border-border/40 dark:bg-card/40 dark:hover:bg-muted/40 shadow-xs flex items-center group"
            onClick={handleQueueButtonClick}
            title={
              !isPaused && displayItem
                ? t('查看分析队列 - 当前: {ws}{name}', {
                    ws: displayItem.workspaceName ? `【${displayItem.workspaceName}】` : '',
                    name: displayItem.name
                  })
                : backfillCurrent
                  ? `${t('视频分析：已完成 {done}/{total} 个片段', {
                      done: backfillCurrent.completedSlices,
                      total: backfillCurrent.targetSlices
                    })} · ${t('导入新文件会自动暂停让路')}`
                  : t('查看分析队列 - {count} 个文件等待中', { count: waiting })
            }
          >
            {/* 背景进度条层：主队列自适应进度条 / 独立视频补全进度条（互不干扰） */}
            {!isPaused && displayItem ? (
              <div
                className="absolute inset-0 rounded-lg pointer-events-none overflow-hidden ph-no-capture"
                style={{
                  transform: `scaleX(${animScale})`,
                  transformOrigin: 'left',
                  transition: !enableTransition
                    ? 'none'
                    : displayedProgress >= 100
                      ? 'transform 0.35s cubic-bezier(0.2, 0.8, 0.2, 1)'
                      : displayItem.stage === 1
                        ? 'transform 0.15s ease-out'
                        : displayItem.stage === 2
                          ? config?.analysisMode === 'simple' || config?.analysisMode === 'sample'
                            ? 'transform 3.5s cubic-bezier(0.08, 0.82, 0.17, 1)'
                            : 'transform 5.0s cubic-bezier(0.05, 0.7, 0.15, 1)'
                          : displayItem.stage === 3
                            ? 'transform 3.5s cubic-bezier(0.08, 0.82, 0.17, 1)'
                            : 'transform 5.5s cubic-bezier(0.08, 0.82, 0.17, 1)'
                }}
              >
                {/* 进度底色：自适应明暗的双色渐变 */}
                <div className="absolute inset-0 bg-gradient-to-r from-blue-500/15 via-sky-500/20 to-blue-600/20 dark:from-blue-600/25 dark:via-indigo-500/30 dark:to-sky-400/30" />

                {/* AI 思考中流光扫描动效 */}
                <div
                  className="absolute inset-0 pointer-events-none opacity-70 dark:opacity-80"
                  style={{
                    background:
                      'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.2) 35%, rgba(186,230,253,0.3) 50%, rgba(255,255,255,0.2) 65%, transparent 100%)',
                    backgroundSize: '800px 100%',
                    animation: 'shimmer 2.4s infinite ease-in-out'
                  }}
                />

                {/* 头部先导光标线 */}
                <div className="absolute top-0 right-0 bottom-0 w-[2px] bg-gradient-to-b from-sky-400/50 via-sky-400/90 to-sky-400/50 dark:from-sky-300/60 dark:via-white/90 dark:to-sky-300/60 shadow-[0_0_6px_rgba(56,189,248,0.5)]" />
              </div>
            ) : backfillCurrent ? (
              <div
                data-testid="footer-video-backfill-bar"
                className="absolute inset-0 rounded-lg pointer-events-none overflow-hidden ph-no-capture"
                style={{
                  transform: `scaleX(${backfillScale})`,
                  transformOrigin: 'left',
                  transition: 'transform 0.4s ease-out'
                }}
              >
                <div className="absolute inset-0 bg-gradient-to-r from-cyan-500/15 via-sky-500/20 to-cyan-600/20 dark:from-cyan-600/25 dark:via-sky-500/30 dark:to-cyan-400/30" />
                <div
                  className="absolute inset-0 pointer-events-none opacity-70 dark:opacity-80"
                  style={{
                    background:
                      'linear-gradient(90deg, transparent 0%, rgba(255,255,255,0.2) 35%, rgba(165,243,252,0.3) 50%, rgba(255,255,255,0.2) 65%, transparent 100%)',
                    backgroundSize: '800px 100%',
                    animation: 'shimmer 2.4s infinite ease-in-out'
                  }}
                />
                <div className="absolute top-0 right-0 bottom-0 w-[2px] bg-gradient-to-b from-cyan-400/50 via-cyan-400/90 to-cyan-400/50" />
              </div>
            ) : null}

            {/* 前景文字内容 */}
            <span className="relative z-10 text-foreground dark:text-foreground flex items-center gap-1.5">
              {/* 状态指示小圆点 */}
              <span
                className={`inline-block w-1.5 h-1.5 rounded-full transition-colors ${
                  !isPaused && displayItem
                    ? 'bg-blue-500 dark:bg-sky-400 animate-pulse shadow-[0_0_6px_rgba(59,130,246,0.6)]'
                    : backfillCurrent
                      ? 'bg-cyan-500 dark:bg-cyan-400 animate-pulse shadow-[0_0_6px_rgba(6,182,212,0.6)]'
                      : 'bg-muted-foreground/40'
                }`}
              />

              {isPaused ? (
                <span className="text-yellow-500 font-medium">{t('队列暂停')}</span>
              ) : displayItem ? (
                <>
                  <span className="text-blue-600 dark:text-sky-400 font-semibold tracking-tight">
                    {getStageLabel('analyzing', displayItem.stage)}:
                  </span>
                  <span className="max-w-[220px] truncate text-foreground/90 font-medium">
                    {displayItem.workspaceName ? `【${displayItem.workspaceName}】` : ''}
                    {displayItem.name}
                  </span>
                  <span className="text-muted-foreground/40">·</span>
                  <span className="text-muted-foreground font-normal">
                    {t('等待: {count}', { count: waiting })}
                  </span>
                </>
              ) : !isQueueAnalyzing && lifecyclePhase === 'warming_up' ? (
                <>
                  <span className="text-blue-600 dark:text-sky-400 font-semibold tracking-tight animate-pulse">
                    {warmupHintCode === 'loading_models'
                      ? t('正在加载识别模型，首次准备稍慢…')
                      : t('正在准备分析引擎，完成后自动开始')}
                  </span>
                  <span className="text-muted-foreground/40">·</span>
                  <span className="text-muted-foreground font-normal">
                    {t('等待: {count}', { count: waiting })}
                  </span>
                </>
              ) : backfillCurrent ? (
                <>
                  <span className="text-cyan-600 dark:text-cyan-400 font-semibold tracking-tight">
                    {t('视频补全')} ({backfillCurrent.completedSlices}/
                    {backfillCurrent.targetSlices}):
                  </span>
                  <span className="max-w-[220px] truncate text-foreground/90 font-medium">
                    {backfillCurrent.workspaceName ? `【${backfillCurrent.workspaceName}】` : ''}
                    {backfillCurrent.fileName}
                  </span>
                  <span className="text-muted-foreground/40">·</span>
                  <span className="text-muted-foreground font-normal">
                    {t('待补: {count}', { count: videoBackfill?.pendingVideoCount ?? 0 })}
                  </span>
                </>
              ) : (
                <>
                  <span className="text-muted-foreground font-medium">{t('空闲')}</span>
                  <span className="text-muted-foreground/40">·</span>
                  <span className="text-muted-foreground font-normal">
                    {videoBackfill?.userPaused && (videoBackfill?.pendingVideoCount ?? 0) > 0
                      ? t('待补暂停: {count}', { count: videoBackfill.pendingVideoCount })
                      : t('等待: {count}', { count: waiting })}
                  </span>
                </>
              )}
            </span>
          </button>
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
          <span className="text-xs text-muted-foreground opacity-50 pr-2">v{__APP_VERSION__}</span>
          {__IS_DEV__ &&
            (() => {
              const devBuildLabel = getDevBuildLabel(t)
              return (
                <>
                  <span className="text-xs text-muted-foreground/30 mx-1.5">|</span>
                  {/* 开发模式标识：区域 - 环境 - Worktree/分支名，便于区分多 Worktree 并发实例 */}
                  <span
                    className="text-xs px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 font-medium whitespace-nowrap max-w-[200px] truncate inline-block align-middle"
                    title={`${t('开发模式标识：区域 - 环境 - 分支')} (${devBuildLabel})`}
                  >
                    {devBuildLabel}
                  </span>
                </>
              )
            })()}
          {renderUpdateStatus()}
        </div>
      </footer>
    </>
  )
}
