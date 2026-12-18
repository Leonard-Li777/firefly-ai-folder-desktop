import React, { useEffect, useState } from 'react'
import {
  Award,
  Ban,
  Brain,
  CircleCheck,
  CircleX,
  CircleAlert,
  Clock,
  Cloud,
  Cpu,
  Download,
  Eye,
  FolderTree,
  Plus,
  Power,
  RotateCw,
  Box,
  Tags,
  Zap,
  Sparkles
} from 'lucide-react'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Label } from '../ui/label'
import { Switch } from '../ui/switch'
import { captureEvent } from '../../lib/posthog'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { useSettingsConfig, useSettingsStore } from '../../stores/settings-store'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { AIErrorType, AIServiceStatus } from '@firefly/types'
import { ErrorNormalizer } from '@firefly/shared'
import { useAIServiceStore } from '../../stores/ai-service-store'
import { useEngineStore } from '../../stores/engine-store'
import { useLlmGatewaySnapshot } from '../../hooks/useLlmGatewaySnapshot'
import { toast } from '../common/Toast'
import { CloudModelConfigSettings } from './cloud-model-config-settings'
import { CloudErrorCard } from './cloud-error-card'
import { VramArbiterMeterCard } from './VramArbiterMeterCard'
import { CpuEngineDashboard } from './cpu-engine-dashboard'
import {
  deriveEngineBadge,
  deriveEngineHealthState,
  formatBackendLabel,
  isEngineServiceOnline,
  isEngineServiceReady,
  type EngineBadgeResult,
  type EngineBadgeStatus
} from '../../lib/engine-status-badge'
import {
  useCloudEngineStatusStore,
  isCloudStrictConnected
} from '../../stores/cloud-engine-status-store'
import { runCloudProbe } from '../../lib/cloud-engine-probe'
import type { CloudModelConfig } from '@firefly/types'

/** 高级引擎类型（开启状态下三选一）：轻量CPU引擎 | 萤核AI引擎（本地） | 云端AI引擎 */
type ActiveEngineMode = 'cpu' | 'local' | 'cloud'

/**
 * 引擎健康状态文案表（PRD-0044：熔断行话改通俗文案；
 * Fix-05：不得以模块级静态对象持有裸文案，改为函数返回对象
 * 以保证切换语言时翻译即时刷新、t() 只收静态字符串）
 */
function getCircuitLabels(
  t: (key: string) => string
): Record<string, { text: string; tone: 'green' | 'yellow' | 'red' | 'gray' }> {
  return {
    closed: { text: t('引擎状态良好'), tone: 'green' },
    half_open: { text: t('引擎偶发异常，正在自动尝试'), tone: 'yellow' },
    open: { text: t('引擎连续失败，已临时停用并由检索式引擎兜底'), tone: 'red' }
  }
}

const STATUS_ICON_MAP = {
  connected: <CircleCheck className="h-3.5 w-3.5" />,
  disconnected: <CircleX className="h-3.5 w-3.5" />,
  starting: <Clock className="h-3.5 w-3.5" />,
  error: <CircleAlert className="h-3.5 w-3.5" />
}

/**
 * 高级AI引擎配置组件（分层重构版）
 *
 * 层次结构：
 * 1. 顶部提供「开启高级AI引擎」总控 Switch 开关（默认开启）；
 * 2. 开关关闭（disabled）：仅展示基础AI引擎兜底的禁用说明卡片，不展示单选和具体配置；
 * 3. 开关开启（enabled）：展示「萤核AI引擎」与「云端AI引擎」两个 Radio 单选，并在其下方通栏展示当前模式解析与配置。
 */
export const AIEngineConfigSettings: React.FC = () => {
  const { t } = useVoerkaI18n(i18nScope)
  // 订阅配置对象：本组件在 render 阶段用 getConfigValue() 读值，仅订阅 aiServiceMode /
  // 云端四键不足以覆盖其余配置键，缺少订阅会导致修改后不重渲染，UI 不回显
  useSettingsConfig()
  const aiServiceMode = useSettingsStore(s => s.config?.aiServiceMode)
  // 是否启用高级AI引擎：默认开启（未设置或不为 'disabled' 时均为开启态）
  const isDeveloperMode = usePluginCenterStore(s => s.isDeveloperMode)
  const isEnabled = aiServiceMode !== 'disabled'
  const isCloudMode = aiServiceMode === 'cloud'
  const isCpuMode = aiServiceMode === 'cpu'
  const isLocalMode = aiServiceMode === 'local' || (!isCloudMode && !isCpuMode && isEnabled)
  /** 当前激活的高级引擎（在开启态下三选一） */
  const activeMode: ActiveEngineMode = isCloudMode ? 'cloud' : isCpuMode ? 'cpu' : 'local'

  const getConfigValue = useSettingsStore(s => s.getConfigValue)
  const updateConfigValue = useSettingsStore(s => s.updateConfigValue)
  // 订阅云端配置字段：配置改坏时徽章需立即重算（AI_CLOUD_* 变更必须触发重渲染）
  const cloudProviderCfg = useSettingsStore(
    s => (s.config as any)?.aiCloudProvider as string | undefined
  )
  const cloudApiKeyCfg = useSettingsStore(
    s => (s.config as any)?.aiCloudApiKey as string | undefined
  )
  const cloudBaseUrlCfg = useSettingsStore(
    s => (s.config as any)?.aiCloudBaseUrl as string | undefined
  )
  const cloudSelectedModelCfg = useSettingsStore(
    s => (s.config as any)?.aiCloudSelectedModelId as string | undefined
  )

  // 记录上一次激活的模式（用于关闭后再次打开时还原），若无则默认为 local 萤核引擎
  const [lastActiveMode, setLastActiveMode] = useState<ActiveEngineMode>(
    aiServiceMode === 'cloud' ? 'cloud' : aiServiceMode === 'cpu' ? 'cpu' : 'local'
  )

  useEffect(() => {
    if (aiServiceMode === 'local' || aiServiceMode === 'cloud' || aiServiceMode === 'cpu') {
      setLastActiveMode(aiServiceMode)
    }
  }, [aiServiceMode])

  // 大模型统一网关快照状态 (TASK-04 / Spec §5.3)
  // TM-W2 / J-02：废除原 5s 周期轮询，改为与 Footer 共享的 push 订阅；
  // 仅启动未就绪 / 断连窗口经统一受控退避兜底拉取，就绪后停表（0 常驻定时器）。
  const { snapshot: llmSnapshot, refresh: refreshLlmSnapshot } = useLlmGatewaySnapshot()

  // 3秒过渡平滑与逃生按钮机制 (TASK-04 / Spec §5.2 / AC-03)
  const [switchingTarget, setSwitchingTarget] = useState<ActiveEngineMode | null>(null)
  const [showEscapeHatch, setShowEscapeHatch] = useState(false)
  const previousModeRef = React.useRef<ActiveEngineMode>(activeMode)
  const switchTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  // 组件卸载时清理逃生舱计时器，防止泄漏
  useEffect(() => {
    return () => {
      if (switchTimerRef.current) {
        clearTimeout(switchTimerRef.current)
      }
    }
  }, [])

  // 引擎快照统一走全局引擎状态 store（PRD-0044 任务 #5），与 Footer 等消费方共享同一份订阅
  const snapshot = useEngineStore(s => s.snapshot)
  const loading = useEngineStore(s => s.loading)
  const loadSnapshot = useEngineStore(s => s.load)
  const [actionPending, setActionPending] = useState<string | null>(null)
  const aiServiceStatus = useAIServiceStore(s => s.status)
  // 引擎推理服务是否已启动（口径统一走 isEngineServiceReady：
  // 引擎在推理中会由 `ready` 切换为 `processing`，两者同属「已启动」，只认 'ready' 会导致
  // 分析文件时按钮与徽章在「已启动/已连接」之间交替闪现）
  const engineServiceReady = isEngineServiceReady(snapshot?.raw?.status)

  // 本地引擎异常判定（PRD-0045）：
  // 1. 若本地引擎已就绪运行（含推理中 processing），绝对不属于引擎异常；
  // 2. 若引擎明确上报 status === 'error' 或熔断器被触发开路（circuitState === 'open'），属于引擎异常；
  // 3. 引擎**离线**（无任何状态快照）时，AI 服务处于 ERROR 态才属于引擎异常。
  //
  // 第 3 条必须限定「离线」：引擎在线（HTTP 快照可达）且自身未报 error 时，渲染层的 AI 服务 ERROR
  // 只是某次请求失败后的滞留标记，而「引擎健康状况」同源于熔断器会得出「良好」，
  // 两者并存即出现「引擎异常 + 引擎状态良好」自相矛盾（用户已两次报告）。
  // 滞留错误仍在引擎就绪时由下方自愈 effect 与 engine-store 统一清除。
  const isEngineFailed =
    !isCloudMode &&
    !engineServiceReady &&
    (snapshot?.raw?.status === 'error' ||
      snapshot?.circuitState === 'open' ||
      (!snapshot?.connected && aiServiceStatus === AIServiceStatus.ERROR))

  // 当本地引擎处于就绪态时，自动自愈清除陈旧的历史错误，避免状态滞留导致误报「引擎异常」
  useEffect(() => {
    if (!isCloudMode && engineServiceReady) {
      const store = useAIServiceStore.getState()
      if (store.status === AIServiceStatus.ERROR) {
        store.clearError()
        store.updateStatus(AIServiceStatus.IDLE)
      }
    }
  }, [isCloudMode, engineServiceReady])

  // 云端引擎状态面（PRD-0045）
  const cloudStarted = useCloudEngineStatusStore(s => s.cloudStarted)
  const cloudProbeState = useCloudEngineStatusStore(s => s.cloudProbeState)
  const cloudEngineFailed = useCloudEngineStatusStore(s => s.cloudEngineFailed)
  const cloudModelsFetched = useCloudEngineStatusStore(s => s.cloudModelsFetched)
  const cloudLastError = useCloudEngineStatusStore(s => s.cloudLastError)
  const [cloudRetesting, setCloudRetesting] = useState(false)

  /** 云端「已连接」严格条件：已拉取模型列表 且 当前激活配置已选模型 */
  const cloudStrictConnected = isCloudStrictConnected(
    cloudModelsFetched,
    !!(cloudSelectedModelCfg ?? getConfigValue<string>('AI_CLOUD_SELECTED_MODEL_ID'))?.trim()
  )

  /**
   * 云端配置是否「基本可用」：已选服务商 且 已填写 Key（ollama 本地服务免 Key）。
   * 未配置时切到云端并不存在任何真实的启动动作可等待，必须直接引导用户完成配置，
   * 而不是抛出「引擎切换正在进行中」的伪等待提示（否则用户只能干等或被迫取消）。
   */
  const cloudConfigBasicallyValid = React.useMemo(() => {
    const provider = (cloudProviderCfg ?? getConfigValue<string>('AI_CLOUD_PROVIDER'))?.trim()
    const apiKey = (cloudApiKeyCfg ?? getConfigValue<string>('AI_CLOUD_API_KEY'))?.trim()
    return !!provider && (provider === 'ollama' || !!apiKey)
  }, [cloudProviderCfg, cloudApiKeyCfg, getConfigValue])

  /** 正在切往云端、但云端尚未完成配置：逃生横条改为配置引导态 */
  const awaitingCloudSetup = switchingTarget === 'cloud' && !cloudConfigBasicallyValid

  /** 切换高级AI引擎总控开关 */
  const handleToggleEnabled = (checked: boolean) => {
    if (checked) {
      const targetMode: ActiveEngineMode = lastActiveMode || 'local'
      updateConfigValue('AI_SERVICE_MODE', targetMode)
      if (window.electronAPI?.llmGateway?.setDesiredMode) {
        window.electronAPI.llmGateway.setDesiredMode(targetMode).catch(err => {
          console.warn('[AiEngineConfigSettings] 启用设置生效底座失败:', err)
        })
      }
      captureEvent('启用生成式引擎', { mode: targetMode })
      void useSettingsStore.getState().saveSettings?.()
    } else {
      updateConfigValue('AI_SERVICE_MODE', 'disabled')
      if (window.electronAPI?.llmGateway?.setDesiredMode) {
        window.electronAPI.llmGateway.setDesiredMode('disabled').catch(err => {
          console.warn('[AiEngineConfigSettings] 停用设置生效底座失败:', err)
        })
      }
      captureEvent('停用生成式引擎')
      // 显式调用 IPC 请求关闭高级AI引擎程序
      if (typeof window.electronAPI?.engineBridge?.shutdown === 'function') {
        window.electronAPI.engineBridge.shutdown().catch(err => {
          console.warn('[AiEngineConfigSettings] 关闭高级引擎失败:', err)
        })
      }
      void useSettingsStore.getState().saveSettings?.()
    }
  }

  /** 在开启态下切换底座引擎 (含3秒平滑过渡与逃生机制) */
  const selectEngine = (mode: ActiveEngineMode) => {
    if (mode === activeMode) return
    previousModeRef.current = activeMode
    setLastActiveMode(mode)
    setSwitchingTarget(mode)

    // 云端未完成配置：不存在可等待的启动动作，立即给出配置引导而非等满 3 秒抛伪等待文案
    const needsCloudSetup = mode === 'cloud' && !cloudConfigBasicallyValid
    setShowEscapeHatch(needsCloudSetup)

    // 启动 3000ms 逃生计时器 (AC-03)：仅真实切换（有启动动作可等待）时才需要
    if (switchTimerRef.current) clearTimeout(switchTimerRef.current)
    if (!needsCloudSetup) {
      switchTimerRef.current = setTimeout(() => {
        setShowEscapeHatch(true)
      }, 3000)
    }

    updateConfigValue('AI_SERVICE_MODE', mode)
    if (mode === 'cpu' || mode === 'cloud') {
      if (typeof window.electronAPI?.engineBridge?.shutdown === 'function') {
        window.electronAPI.engineBridge.shutdown().catch(err => {
          console.warn('[AiEngineConfigSettings] 切换模式时关闭萤核AI引擎异常:', err)
        })
      }
    }
    if (window.electronAPI?.llmGateway?.setDesiredMode) {
      window.electronAPI.llmGateway.setDesiredMode(mode).catch(err => {
        console.warn('[AiEngineConfigSettings] 切换生效引擎失败:', err)
      })
    }
    captureEvent('切换生效引擎', { mode })
    void useSettingsStore.getState().saveSettings?.()
  }

  /** 取消切换并恢复原引擎 (AC-03 逃生舱) */
  const cancelSwitchingAndRevert = () => {
    if (switchTimerRef.current) clearTimeout(switchTimerRef.current)
    const prev = previousModeRef.current
    setShowEscapeHatch(false)
    setSwitchingTarget(null)
    updateConfigValue('AI_SERVICE_MODE', prev)
    if (window.electronAPI?.llmGateway?.setDesiredMode) {
      window.electronAPI.llmGateway.setDesiredMode(prev).catch(err => {
        console.warn('[AiEngineConfigSettings] 逃生恢复原引擎失败:', err)
      })
    }
    toast.info(t('已取消切换并恢复原引擎'))
  }

  // 监听目标底座就绪状态，就绪时自动收起切换状态
  useEffect(() => {
    if (switchingTarget && activeMode === switchingTarget) {
      const isTargetReady =
        (switchingTarget === 'cpu' &&
          (llmSnapshot?.runtime?.cpu === 'ready' || llmSnapshot?.runtime?.cpu === 'stopped')) ||
        (switchingTarget === 'local' && (engineServiceReady || snapshot?.connected)) ||
        (switchingTarget === 'cloud' && (cloudStarted || cloudStrictConnected))
      if (isTargetReady) {
        if (switchTimerRef.current) clearTimeout(switchTimerRef.current)
        setSwitchingTarget(null)
        setShowEscapeHatch(false)
      }
    }
  }, [
    switchingTarget,
    activeMode,
    llmSnapshot,
    engineServiceReady,
    snapshot?.connected,
    cloudStarted,
    cloudStrictConnected
  ])

  // 挂载即拉取初始快照并订阅主进程广播，卸载时取消订阅（store 内部完成首次 load）
  useEffect(() => {
    return useEngineStore.getState().subscribe()
  }, [])

  /**
   * 切到云端时自动连通性探针（复用 testConfig，PRD-0045 user story #9）。
   * 配置基本可用才探测；成功点亮已启动，失败写入错误卡/引擎异常。
   */
  const runCloudAutoProbe = React.useCallback(async () => {
    const provider = (cloudProviderCfg ?? getConfigValue<string>('AI_CLOUD_PROVIDER'))?.trim()
    const apiKey = (cloudApiKeyCfg ?? getConfigValue<string>('AI_CLOUD_API_KEY'))?.trim()
    const model = (
      cloudSelectedModelCfg ?? getConfigValue<string>('AI_CLOUD_SELECTED_MODEL_ID')
    )?.trim()
    const baseUrl = (cloudBaseUrlCfg ?? getConfigValue<string>('AI_CLOUD_BASE_URL'))?.trim()
    // ollama 免 Key；模型列表路径不强制已选模型
    const basicallyValid = !!provider && (provider === 'ollama' || !!apiKey)
    if (!basicallyValid) {
      // 配置尚未完整（用户刚切到云端、还未选择服务商/填写 Key），
      // 清除可能残留的旧错误卡，避免「还没做任何选择就突兀弹出错误详情」
      useCloudEngineStatusStore.getState().clearCloudError()
      return
    }

    const probeConfig: CloudModelConfig = {
      provider: provider as string,
      apiKey: apiKey || '',
      baseUrl: baseUrl || undefined,
      model: model || ''
    }
    await runCloudProbe(probeConfig, { asActiveEngine: true, stage: 'chat-probe' })
  }, [getConfigValue, cloudProviderCfg, cloudApiKeyCfg, cloudSelectedModelCfg, cloudBaseUrlCfg])

  useEffect(() => {
    if (!isCloudMode) return
    void runCloudAutoProbe()
  }, [isCloudMode, runCloudAutoProbe])

  /**
   * 配置改坏（激活配置不再完整）时熄灭已启动（PRD-0045 Q10 B）。
   * 依赖显式订阅的云端配置字段，保证变更即重算。
   */
  const cloudConfigKey = [
    cloudProviderCfg || '',
    cloudApiKeyCfg || '',
    cloudBaseUrlCfg || '',
    cloudSelectedModelCfg || ''
  ].join('|')

  useEffect(() => {
    if (!isCloudMode) return
    const model = (
      cloudSelectedModelCfg ?? getConfigValue<string>('AI_CLOUD_SELECTED_MODEL_ID')
    )?.trim()
    const provider = (cloudProviderCfg ?? getConfigValue<string>('AI_CLOUD_PROVIDER'))?.trim()
    const apiKey = (cloudApiKeyCfg ?? getConfigValue<string>('AI_CLOUD_API_KEY'))?.trim()
    const valid = !!provider && !!model && (provider === 'ollama' || !!apiKey)
    if (!valid && (cloudStarted || cloudModelsFetched || cloudEngineFailed)) {
      useCloudEngineStatusStore.getState().extinguishForInvalidConfig()
    }
  }, [
    cloudConfigKey,
    isCloudMode,
    cloudStarted,
    cloudModelsFetched,
    cloudEngineFailed,
    cloudProviderCfg,
    cloudApiKeyCfg,
    cloudSelectedModelCfg,
    getConfigValue
  ])

  /**
   * 上报引擎桥接操作失败到全局 AI 服务错误 store。
   *
   * 背景：`engineBridge.startService/stopService/openUI` 以 `{ ok:false, error }` 表达失败而**不抛错**，
   * 旧实现只在主进程记 warn，用户侧完全看不到（引擎面板无内容、Footer 无提示）。
   * 这里统一转成标准 AIServiceError 并写入 store —— setError 会同时把 status 置为 ERROR，
   * 于是 Footer 错误信息区（`showAiError` 依赖 `status===ERROR || !!error`）会立即展示该错误；
   * 采用引擎类错误码（SERVER_START_FAILED / SERVER_STOP_FAILED）可命中 `isEngineSourcedError`，
   * 使错误对话框给出「在引擎中查看」深链，与「引擎面板优先、Footer 其次」的展示约定一致。
   */
  const reportBridgeError = (key: string, message: string) => {
    const detail = message?.trim() || t('操作失败，请查看日志')
    const aiErrorType =
      key === 'stop-service' ? AIErrorType.SERVER_STOP_FAILED : AIErrorType.SERVER_START_FAILED
    useAIServiceStore
      .getState()
      .setError(ErrorNormalizer.normalize(detail, aiErrorType, 'EngineBridge'))
    toast.error(detail)
  }

  const runAction = async (key: string, fn: () => Promise<unknown>) => {
    setActionPending(key)
    try {
      const result = await fn()
      // 桥接方法不抛错，改用 { ok:false, error } 表达失败，必须显式识别否则会被静默吞掉
      if (result && typeof result === 'object' && (result as { ok?: boolean }).ok === false) {
        reportBridgeError(key, (result as { error?: string }).error || '')
      } else if (key === 'start-service') {
        // 启动成功：清掉上一次失败残留的错误，否则 Footer 会一直挂着过期错误行
        const store = useAIServiceStore.getState()
        if (store.status === AIServiceStatus.ERROR) {
          store.clearError()
          store.updateStatus(AIServiceStatus.IDLE)
        }
      }
      await loadSnapshot()
    } catch (e) {
      console.error(`引擎桥接操作 [${key}] 失败:`, e)
      reportBridgeError(key, e instanceof Error ? e.message : String(e))
    } finally {
      setActionPending(null)
    }
  }

  /**
   * 引擎状态徽章（PRD-0045）：单枚互斥文案 + 仅选中着色。
   * 萤核已启动 = 推理服务就绪（raw.status ∈ { ready, processing }，推理中同属已启动）。
   * 云端已连接 = 已拉取模型列表且已选模型（严格条件）。
   * 文案按 status 用 t(静态字面量) 包裹（t 只收静态字符串）。
   */
  const badgeText = (status: EngineBadgeStatus): string => {
    switch (status) {
      case 'error':
        return t('引擎异常')
      case 'started':
        return t('已启动')
      case 'connected':
        return t('已连接')
      case 'detecting':
        return t('检测中...')
      case 'not-deployed':
        return t('引擎未部署')
      default:
        return t('未连接')
    }
  }

  const badgeIcon = (icon: EngineBadgeResult['icon']): React.ReactNode => {
    if (icon === 'connected' || icon === 'started') return STATUS_ICON_MAP.connected
    if (icon === 'starting') return STATUS_ICON_MAP.starting
    if (icon === 'disconnected') return STATUS_ICON_MAP.disconnected
    return STATUS_ICON_MAP.error
  }

  const buildBadge = (
    mode: ActiveEngineMode
  ): { icon: React.ReactNode; text: string; cls: string } => {
    const selected = activeMode === mode
    const raw: EngineBadgeResult =
      mode === 'local'
        ? deriveEngineBadge({
            selected,
            local: {
              detecting: loading && !snapshot,
              failed: isEngineFailed,
              connected: !!snapshot?.connected,
              // 推理中（processing）同样属于「已启动」，否则分析文件时徽章会在
              // 「已启动」与「已连接」之间反复跳变
              started: engineServiceReady,
              available: snapshot?.available !== false
            }
          })
        : deriveEngineBadge({
            selected,
            cloud: {
              failed: cloudEngineFailed,
              started: cloudStarted,
              connected: cloudStrictConnected,
              probing: cloudProbeState === 'probing'
            }
          })
    return { icon: badgeIcon(raw.icon), text: badgeText(raw.status), cls: raw.cls }
  }

  const renderStatusBadge = (mode: ActiveEngineMode) => {
    const b = buildBadge(mode)
    return (
      <Badge className={`font-semibold px-2 py-0.5 text-[11px] rounded-full border ${b.cls}`}>
        {b.icon}
        <span className="ml-1">{b.text}</span>
      </Badge>
    )
  }

  const statusBadge = buildBadge('local')
  // 在渲染期内构造文案表，语言切换时随 t 自动刷新；text 已完成翻译，直接渲染
  const circuitLabels = getCircuitLabels(t)
  // 健康状态与徽章同源派生（deriveEngineHealthState）：
  // 引擎自报 error 时健康卡不再显示「引擎状态良好」，从根上杜绝与「引擎异常」徽章并存
  const circuit = snapshot
    ? (circuitLabels[deriveEngineHealthState(snapshot)] ?? circuitLabels.closed)
    : null

  /** 萤核分支两态（PRD-0044）：已连接 = 引擎状态卡；未连接 = 提示卡 + 聚焦主按钮 */
  const isLocalBranch =
    isEnabled && (activeMode === 'local' || (!isDeveloperMode && activeMode === 'cpu'))
  const isCpuBranch = isEnabled && activeMode === 'cpu' && isDeveloperMode
  const engineConnected = !!snapshot?.connected
  // 引擎侧 AI 推理服务是否运行中（引擎契约：llama.cpp 子进程存活时 status 为
  // "ready"（空闲）或 "processing"（推理中），"starting" 表示正在拉起）。
  // 三者一律展示「停止服务」：服务一旦被拉起，无论当前是否在分析文件都不应回退为「启动服务」，
  // 否则分析过程中两按钮会交替闪现。
  const serviceRunning = isEngineServiceOnline(snapshot?.raw?.status)
  // 引擎已连接但尚未安装任何模型且推理服务未运行（首次初始化态）：
  // 严格判断 modelCount === 0（区分于尚未拉取完成的 null/undefined），避免首帧误闪引导页
  const needsInitialModelSetup = engineConnected && snapshot?.modelCount === 0 && !serviceRunning
  const openEngineBtnRef = React.useRef<HTMLButtonElement>(null)
  const manageModelsBtnRef = React.useRef<HTMLButtonElement>(null)

  /** 设备显存不足 4GB 预警 (Spec §5.2 / AC-02) */
  const isVramLow = React.useMemo(() => {
    const vramBytes = snapshot?.raw?.hardware?.vram_bytes
    if (typeof vramBytes === 'number' && vramBytes > 0) {
      return vramBytes < 4 * 1024 * 1024 * 1024
    }
    return false
  }, [snapshot?.raw?.hardware?.vram_bytes])

  /** 底座安装态感知（萤核AI引擎为内置捆绑组件，恒为已安装） */
  const cpuInstalled = llmSnapshot?.installation?.cpu === 'installed'
  // corrupt：DB 记录已安装，但物理权重缺失/校验失败。必须与「未安装」区分，
  // 否则用户在插件中心看到「已安装」而此处显示「未安装」，产生矛盾且误导。
  const cpuCorrupt = llmSnapshot?.installation?.cpu === 'corrupt'
  const localInstalled = true

  // 自动纠偏：若当前配置模式为 cpu，但快照明确上报未安装，自动矫正为默认内置的 local 萤核AI引擎
  useEffect(() => {
    if (
      activeMode === 'cpu' &&
      llmSnapshot !== null &&
      llmSnapshot.installation?.cpu === 'not_installed'
    ) {
      console.log(
        '[AiEngineConfigSettings] 检测到当前模式为 cpu 但未安装，自动矫正为 local 萤核AI引擎'
      )
      updateConfigValue('AI_SERVICE_MODE', 'local')
      if (window.electronAPI?.llmGateway?.setDesiredMode) {
        window.electronAPI.llmGateway.setDesiredMode('local').catch(() => {})
      }
      void useSettingsStore.getState().saveSettings?.()
    }
  }, [activeMode, llmSnapshot, updateConfigValue])

  /** 轻量CPU状态徽章 (TASK-04 / Spec §5.3) */
  const renderCpuBadge = () => {
    const isSelected = activeMode === 'cpu'
    const cpuRuntime = llmSnapshot?.runtime?.cpu
    const unavailable = llmSnapshot?.unavailableReason

    if (!cpuInstalled && llmSnapshot !== null) {
      // corrupt（DB 已安装但物理权重损坏/丢失）与 not_installed（真未安装）区分显示，
      // 避免与插件中心「已安装」状态自相矛盾、误导用户。
      if (cpuCorrupt) {
        return (
          <Badge className="font-semibold px-2 py-0.5 text-[11px] rounded-full border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400">
            <CircleAlert className="h-3.5 w-3.5 mr-1" />
            {t('文件损坏，需修复')}
          </Badge>
        )
      }
      return (
        <Badge className="font-semibold px-2 py-0.5 text-[11px] rounded-full border border-border/60 bg-muted text-muted-foreground">
          <Clock className="h-3.5 w-3.5 mr-1" />
          {t('未安装')}
        </Badge>
      )
    }

    if (unavailable === 'CRASH_LOOP') {
      return (
        <Badge className="font-semibold px-2 py-0.5 text-[11px] rounded-full border border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400">
          <CircleAlert className="h-3.5 w-3.5 mr-1" />
          {t('熔断保护')}
        </Badge>
      )
    }
    if (unavailable === 'LOW_MEMORY') {
      return (
        <Badge className="font-semibold px-2 py-0.5 text-[11px] rounded-full border border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400">
          <CircleAlert className="h-3.5 w-3.5 mr-1" />
          {t('内存不足')}
        </Badge>
      )
    }
    if (cpuRuntime === 'loading') {
      return (
        <Badge className="font-semibold px-2 py-0.5 text-[11px] rounded-full border border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400 animate-pulse">
          <RotateCw className="h-3.5 w-3.5 mr-1 animate-spin" />
          {t('载入中...')}
        </Badge>
      )
    }
    if (cpuRuntime === 'ready') {
      return (
        <Badge
          className={`font-semibold px-2 py-0.5 text-[11px] rounded-full border ${
            isSelected
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
              : 'border-border/60 bg-muted text-muted-foreground'
          }`}
        >
          <CircleCheck className="h-3.5 w-3.5 mr-1" />
          {t('待命就绪')}
        </Badge>
      )
    }
    return (
      <Badge className="font-semibold px-2 py-0.5 text-[11px] rounded-full border border-border/60 bg-muted text-muted-foreground">
        <Clock className="h-3.5 w-3.5 mr-1" />
        {t('模型未载入')}
      </Badge>
    )
  }

  /** 展示美化模型名称（后端 EngineModelCatalogResolver 与 Snapshot 保证单源权威） */
  const formatFriendlyModelName = (name?: string | null, rawModel?: string | null): string => {
    return name || rawModel || '—'
  }

  // 「打开萤核AI引擎」为未连接态唯一行动点，渲染后自动置于焦点（user story 5）
  useEffect(() => {
    if (isLocalBranch && !engineConnected) {
      openEngineBtnRef.current?.focus()
    }
  }, [isLocalBranch, engineConnected])

  // 首次初始化态（已连接但 0 模型）下，「在萤核AI引擎中管理模型」为唯一主行动点，渲染后自动聚焦
  useEffect(() => {
    if (isLocalBranch && needsInitialModelSetup) {
      manageModelsBtnRef.current?.focus()
    }
  }, [isLocalBranch, needsInitialModelSetup])

  /** 单入口：ensureRunning（经 start IPC）成功后直达引擎界面 */
  const openEngineFlow = async () => {
    const ok = await window.electronAPI.engineBridge.start()
    if (ok) {
      await window.electronAPI.engineBridge.openUI()
    } else {
      toast.error(t('萤核AI引擎启动失败，请从开始菜单手动打开萤核AI引擎后重试'))
    }
  }

  /** 各高级模式在 Radio 卡片内部展示的描述文案 */
  const modeDescriptions: Record<ActiveEngineMode, string> = {
    cpu: t('纯CPU本地运行，内存仅占数百兆，0门槛秒级响应，完全离线私密。'),
    local: t('由萤核AI引擎独立开源应用提供支持硬件加速的本地AI服务，隐私安全离线使用。'),
    cloud: t('连接其它第三方AI服务进行分析，提供更强语言认知能力，需保持网络连接。')
  }

  /** 精致紧凑单选卡片（支持单选禁用与卡片内行动点独立响应） */
  const renderModeOption = (
    mode: ActiveEngineMode,
    name: string,
    desc: string,
    icon: React.ReactNode,
    extraBadge?: React.ReactNode,
    options?: {
      disabled?: boolean
      footerAction?: React.ReactNode
      warningText?: string
    }
  ) => {
    const checked = activeMode === mode
    const isDisabled = options?.disabled ?? false
    return (
      <div
        key={mode}
        role="radio"
        aria-checked={checked}
        aria-disabled={isDisabled}
        aria-label={name}
        onClick={() => {
          if (!isDisabled) {
            selectEngine(mode)
          }
        }}
        className={`group relative flex flex-col justify-between p-4 rounded-2xl border text-left transition-all duration-200 ${
          isDisabled
            ? checked
              ? 'border-primary/50 bg-muted/20 text-foreground ring-1 ring-primary/10'
              : 'opacity-85 border-border/50 bg-muted/10 cursor-not-allowed'
            : checked
              ? 'border-primary bg-primary/[0.04] text-foreground shadow-xs ring-1 ring-primary/20 cursor-pointer'
              : 'border-border/70 bg-card hover:border-primary/40 hover:bg-muted/30 text-muted-foreground hover:text-foreground cursor-pointer'
        }`}
      >
        <div className="flex items-start gap-3.5">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors mt-0.5 ${
              checked && !isDisabled
                ? 'bg-primary/10 text-primary border-primary/20'
                : 'bg-muted/40 text-muted-foreground border-border/40 group-hover:text-foreground'
            }`}
          >
            {icon}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-foreground">{name}</span>
              {extraBadge}
            </div>
            <p className="text-xs text-muted-foreground font-normal mt-1.5 leading-relaxed">
              {desc}
            </p>
            {options?.warningText && (
              <p className="text-[11px] text-amber-600 dark:text-amber-400 font-medium mt-1.5 flex items-center gap-1">
                <CircleAlert className="h-3 w-3 shrink-0" />
                <span>{options.warningText}</span>
              </p>
            )}
          </div>
          <div
            className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-all ${
              isDisabled
                ? checked
                  ? 'border-muted-foreground/60 bg-muted/30 text-muted-foreground'
                  : 'border-muted-foreground/25 bg-transparent'
                : checked
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-muted-foreground/30 group-hover:border-muted-foreground/50 bg-transparent'
            }`}
          >
            {checked && (
              <div
                className={`h-1.5 w-1.5 rounded-full ${
                  isDisabled ? 'bg-muted-foreground' : 'bg-background'
                }`}
              />
            )}
          </div>
        </div>
        {options?.footerAction && (
          <div
            className="mt-3 pt-2.5 border-t border-border/30 flex items-center justify-end"
            onClick={e => e.stopPropagation()}
          >
            {options.footerAction}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="p-6 space-y-5 text-foreground">
      {/* 头部区域：标题改名为「开启高级AI引擎」，右侧直接显示开关 */}
      <div className="flex items-center justify-between gap-4 pb-2 border-b border-border/40">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2.5">
            <h3 className="text-xl font-bold tracking-tight">{t('开启生成式引擎')}</h3>
            <Badge
              className={`font-semibold px-2 py-0.5 text-[11px] rounded-full border ${
                isEnabled
                  ? 'bg-primary/10 text-primary border-primary/20'
                  : 'bg-muted text-muted-foreground border-border/40'
              }`}
            >
              {isEnabled ? t('已启用') : t('已停用')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            {t(
              '选择生效引擎：开启后可以支持更佳的AI分析体验，禁用后仅使用检索式引擎，不开启生成式引擎占用资源'
            )}
          </p>
        </div>
        <Switch
          id="advanced-ai-switch"
          aria-label={t('开启生成式引擎')}
          checked={isEnabled}
          onCheckedChange={handleToggleEnabled}
        />
      </div>

      {/* 关闭态：检索式引擎已有能力 vs 开启生成式引擎可解锁能力对比 */}
      {!isEnabled && (
        <Card className="p-5 border-border/80 shadow-xs rounded-2xl bg-card">
          <div className="flex items-start gap-3.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-muted/50 text-muted-foreground border border-border/40">
              <Ban className="h-[18px] w-[18px]" />
            </div>
            <div className="flex-1 min-w-0">
              <Label className="text-sm font-semibold">{t('已禁用生成式引擎')}</Label>
              <p className="text-xs text-muted-foreground font-normal mt-1 leading-relaxed">
                {t('AI生成式分析已关闭，文件将由内置轻量检索式引擎自动处理。')}
              </p>
              <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* 检索式引擎保留能力列：绿色勾图标 */}
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.04] p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                    <CircleCheck className="h-3.5 w-3.5" />
                    {t('检索式引擎保留能力')}
                  </div>
                  <ul className="mt-2 space-y-1.5">
                    {[
                      t('支持自动给文件打精准标签'),
                      t('支持图文内容语义化搜索'),
                      t('支持智能文件名和描述'),
                      t('支持生成文件整理目录结构，支持按目录结构分类'),
                      t('轻量高速，支持所有硬件环境')
                    ].map(item => (
                      <li
                        key={item}
                        className="flex items-start gap-2 text-xs leading-relaxed text-foreground/80"
                      >
                        <CircleCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
                {/* 开启生成式引擎可解锁能力列：高亮图标 */}
                <div className="rounded-xl border border-primary/20 bg-primary/[0.04] p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
                    <Sparkles className="h-3.5 w-3.5" />
                    {t('开启生成式引擎可解锁')}
                  </div>
                  <ul className="mt-2 space-y-1.5">
                    {[
                      t('智能文件名和描述深度润色（告别机械感）'),
                      t('扩充更多文件标签'),
                      t('图片与视觉内容的自然语言深度描述'),
                      t('文件质量按专业维度智能评分'),
                      t('生成多套文件整理方案供自由选择')
                    ].map(item => (
                      <li
                        key={item}
                        className="flex items-start gap-2 text-xs leading-relaxed text-foreground/80"
                      >
                        <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          </div>
        </Card>
      )}

      {/* 开启态：显示生效底座单选卡 (普通用户默认展示萤核与云端两列，开发者模式展示三列) */}
      {isEnabled && (
        <div className="space-y-5">
          {/* 第二层级：生效引擎单选卡 (Spec §5.1, §5.2 / AC-01, AC-02) */}
          <div
            role="radiogroup"
            aria-label={t('生效引擎')}
            className={`grid grid-cols-1 ${isDeveloperMode ? 'md:grid-cols-3' : 'md:grid-cols-2'} gap-3.5`}
          >
            {/* 卡片 1: 轻量CPU引擎 (Pocket CPU) - 仅开发者模式下可见 */}
            {isDeveloperMode &&
              renderModeOption(
                'cpu',
                t('轻量CPU引擎'),
                modeDescriptions.cpu,
                <Cpu className="h-[18px] w-[18px]" />,
                renderCpuBadge(),
                {
                  disabled: !cpuInstalled && llmSnapshot !== null,
                  footerAction:
                    !cpuInstalled && llmSnapshot !== null ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() => {
                          void useSettingsStore.getState().closeSystemSettings()
                          void usePluginCenterStore.getState().openOverlay()
                          usePluginCenterStore.getState().setSelectedCategory('ai-engine')
                        }}
                      >
                        {cpuCorrupt ? t('去修复') : t('下载引擎')}
                      </Button>
                    ) : undefined
                }
              )}

            {/* 卡片 2: 萤核AI引擎 (Local GPU) */}
            {renderModeOption(
              'local',
              t('萤核AI引擎'),
              modeDescriptions.local,
              <Zap className="h-[18px] w-[18px]" />,
              renderStatusBadge('local'),
              {
                warningText:
                  isVramLow && isDeveloperMode
                    ? t('您的设备显存不足 4GB，推荐使用轻量CPU引擎')
                    : undefined
              }
            )}

            {/* 卡片 3: 云端AI引擎 (Cloud) */}
            {renderModeOption(
              'cloud',
              t('云端AI引擎'),
              modeDescriptions.cloud,
              <Cloud className="h-[18px] w-[18px]" />,
              renderStatusBadge('cloud')
            )}
          </div>

          {/* 3秒平滑过渡逃生横条 (Spec §5.2 / AC-03)；云端未配置时升级为配置引导横条 */}
          {showEscapeHatch && switchingTarget && (
            <div
              className={`flex items-center justify-between p-3.5 rounded-2xl border text-xs shadow-xs animate-in fade-in slide-in-from-top-1 ${
                awaitingCloudSetup
                  ? 'border-primary/30 bg-primary/[0.06] text-primary'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'
              }`}
            >
              <div className="flex items-center gap-2">
                {awaitingCloudSetup ? (
                  <CircleAlert className="h-4 w-4 shrink-0" />
                ) : (
                  <RotateCw className="h-4 w-4 animate-spin shrink-0" />
                )}
                <span>
                  {awaitingCloudSetup
                    ? t('请选择云服务并完成配置，引擎将自动切换...')
                    : t('引擎切换正在进行中（已等待超过 3 秒），您可以继续等待或立即取消。')}
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                className={`h-7 text-xs bg-background/80 text-foreground shrink-0 ml-3 ${
                  awaitingCloudSetup
                    ? 'border-primary/40 hover:bg-primary/10'
                    : 'border-amber-500/40 hover:bg-amber-500/20'
                }`}
                onClick={cancelSwitchingAndRevert}
              >
                {t('取消切换并恢复原引擎')}
              </Button>
            </div>
          )}

          {/* 轻量CPU分支：通俗大白话仪表盘 (仅开发者模式呈现) */}
          {isDeveloperMode && isCpuBranch && (
            <CpuEngineDashboard snapshot={llmSnapshot} onRefresh={refreshLlmSnapshot} />
          )}

          {/* 云端分支：错误卡片 + 云端模型配置区 + 思考模式 */}
          {isCloudMode && (
            <div className="space-y-4">
              <CloudErrorCard
                retesting={cloudRetesting}
                onRetest={async () => {
                  setCloudRetesting(true)
                  try {
                    await runCloudAutoProbe()
                  } finally {
                    setCloudRetesting(false)
                  }
                }}
              />
              <CloudModelConfigSettings />
              <Card className="p-5 border-border/80 shadow-xs rounded-2xl bg-card">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-start gap-3.5 flex-1 min-w-0">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-purple-500/10 text-purple-600 dark:text-purple-400 border border-purple-500/20">
                      <Brain className="h-[18px] w-[18px]" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <Label className="text-sm font-semibold flex items-center gap-2 flex-wrap">
                        <span>{t('模型思考模式')}</span>
                        <span className="text-[11px] font-normal text-purple-600 dark:text-purple-400 bg-purple-500/10 px-2 py-0.5 rounded-full border border-purple-500/20">
                          {t('会增加耗时')}
                        </span>
                      </Label>
                      <p className="text-xs text-muted-foreground font-normal mt-1 leading-relaxed">
                        <span>
                          {t(
                            '开启后允许本地和云端模型开启思考模式，可能提升AI分析质量，但会大大增加响应时间。'
                          )}
                        </span>
                        <span className="text-muted-foreground/70 ml-1">
                          {t('不支持标记 Instruct 的模型。')}
                        </span>
                      </p>
                    </div>
                  </div>
                  <Switch
                    id="thinking-mode-switch"
                    checked={getConfigValue<boolean>('ENABLE_THINKING_MODE') ?? false}
                    onCheckedChange={async checked => {
                      await updateConfigValue('ENABLE_THINKING_MODE', checked)
                      captureEvent('切换思考模式', { enabled: checked })
                    }}
                  />
                </div>
              </Card>
            </div>
          )}

          {/* 萤核分支：两态渲染（未连接提示卡 / 引擎状态卡） + 基础AI引擎兜底提示 */}
          {isLocalBranch && (
            <div className="space-y-4">
              {engineConnected ? (
                /* 已连接态：现代化控制台卡片 */
                <Card className="border-border/80 shadow-xs rounded-2xl bg-card overflow-hidden">
                  {/* 控制台头部：引擎标识 + 主操作按钮 */}
                  <div className="p-5 border-b border-border/40 space-y-3">
                    {/* 顶行：引擎名称+状态 / 主操作 */}
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary border border-primary/20">
                          <Zap className="h-[18px] w-[18px]" />
                        </div>
                        <div className="min-w-0">
                          <Label className="text-sm font-semibold flex items-center gap-2 flex-wrap">
                            {snapshot?.version
                              ? `${t('萤核AI引擎')} v${snapshot.version}`
                              : t('萤核AI引擎')}
                            <Badge
                              className={`font-semibold px-2 py-0.5 text-[11px] rounded-full border ${statusBadge.cls}`}
                            >
                              {statusBadge.icon}
                              <span className="ml-1">{statusBadge.text}</span>
                            </Badge>
                            {snapshot?.devMode && (
                              <Badge
                                variant="outline"
                                className="text-[10px] h-4 px-1.5 font-medium"
                              >
                                DEV
                              </Badge>
                            )}
                          </Label>
                          <p className="text-xs text-muted-foreground mt-0.5 flex items-center gap-1.5">
                            <span>{t('本地通信端口')}:</span>
                            <span className="font-mono font-semibold text-foreground/80">
                              127.0.0.1:{snapshot?.port ?? 38400}
                            </span>
                          </p>
                        </div>
                      </div>
                      {/* 主操作：初始化无模型态下隐藏顶部小按钮，将焦点收口至卡片主区大号引导按钮 */}
                      {!needsInitialModelSetup && (
                        <div className="flex items-center gap-2 shrink-0">
                          {serviceRunning ? (
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={actionPending !== null}
                              onClick={() =>
                                runAction('stop-service', () =>
                                  window.electronAPI.engineBridge.stopService()
                                )
                              }
                              className="h-8 text-xs font-medium"
                            >
                              <CircleX className="h-3.5 w-3.5 mr-1" />
                              {actionPending === 'stop-service' ? t('停止中...') : t('停止服务')}
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="default"
                              disabled={actionPending !== null}
                              onClick={() =>
                                runAction('start-service', () =>
                                  window.electronAPI.engineBridge.startService()
                                )
                              }
                              className="h-8 text-xs font-medium"
                            >
                              <Power className="h-3.5 w-3.5 mr-1" />
                              {actionPending === 'start-service' ? t('启动中...') : t('启动服务')}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={actionPending !== null || !snapshot?.connected}
                            onClick={() =>
                              runAction('open-ui', () =>
                                window.electronAPI.engineBridge.openUI({ panel: 'models' })
                              )
                            }
                            className="h-8 text-xs font-medium"
                          >
                            <Plus className="h-3.5 w-3.5 mr-1" />
                            {t('配置萤核AI引擎')}
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 主体区：无模型初始化态展示聚焦引导卡片；否则展示运行指标网格 */}
                  <div className="p-5">
                    {needsInitialModelSetup ? (
                      <div
                        data-testid="engine-initial-setup-guide"
                        className="flex flex-col items-center text-center py-5 px-5 rounded-xl bg-primary/[0.03] border border-primary/15"
                      >
                        <div className="flex items-center gap-2.5">
                          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary border border-primary/20 shrink-0">
                            <Sparkles className="h-4.5 w-4.5" />
                          </div>
                          <h4 className="text-base font-semibold text-foreground">
                            {t('配置引擎可解锁')}
                          </h4>
                        </div>
                        <p className="text-xs text-muted-foreground mt-1.5 max-w-lg leading-relaxed">
                          {t('本地离线运行、保护数据隐私，安装完成后返回此处即可自动就绪')}
                        </p>

                        {/* 首要特性：主视觉高亮卡片 */}
                        <div className="w-full max-w-xl mt-4 rounded-xl bg-background/90 border border-primary/25 p-3.5 text-left shadow-xs">
                          <div className="flex items-start gap-2.5">
                            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary shrink-0 mt-0.5">
                              <Sparkles className="h-3.5 w-3.5" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-sm font-semibold text-foreground">
                                  {t('更自然且完整的智能文件名和文本、图片描述')}
                                </span>
                                <span className="inline-flex items-center rounded-full bg-primary/10 text-primary px-2 py-0.5 text-[10px] font-medium">
                                  {t('核心提升')}
                                </span>
                              </div>
                              <p className="text-xs text-muted-foreground mt-0.5">
                                {t('告别单词拼凑和机械感')}
                              </p>
                            </div>
                          </div>
                        </div>

                        {/* 次要特性：2×2 紧凑网格 */}
                        <div className="w-full max-w-xl mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-2 text-left">
                          <div className="flex items-start gap-2 rounded-lg bg-muted/30 border border-border/50 px-3 py-2">
                            <Tags className="h-3.5 w-3.5 text-primary/80 shrink-0 mt-0.5" />
                            <span className="text-xs text-foreground/90 leading-snug">
                              {t('扩充更多文件标签')}
                            </span>
                          </div>
                          <div className="flex items-start gap-2 rounded-lg bg-muted/30 border border-border/50 px-3 py-2">
                            <Eye className="h-3.5 w-3.5 text-primary/80 shrink-0 mt-0.5" />
                            <span className="text-xs text-foreground/90 leading-snug">
                              {t('图片与视觉内容的自然语言深度描述')}
                            </span>
                          </div>
                          <div className="flex items-start gap-2 rounded-lg bg-muted/30 border border-border/50 px-3 py-2">
                            <Award className="h-3.5 w-3.5 text-primary/80 shrink-0 mt-0.5" />
                            <span className="text-xs text-foreground/90 leading-snug">
                              {t('文件质量按专业维度智能评分')}
                            </span>
                          </div>
                          <div className="flex items-start gap-2 rounded-lg bg-muted/30 border border-border/50 px-3 py-2">
                            <FolderTree className="h-3.5 w-3.5 text-primary/80 shrink-0 mt-0.5" />
                            <span className="text-xs text-foreground/90 leading-snug">
                              {t('由文件推导目录树，生成多套文件整理方案')}
                            </span>
                          </div>
                        </div>

                        <Button
                          ref={manageModelsBtnRef}
                          size="lg"
                          variant="default"
                          disabled={actionPending !== null || !snapshot?.connected}
                          onClick={() =>
                            runAction('open-ui', () =>
                              window.electronAPI.engineBridge.openUI({ panel: 'models' })
                            )
                          }
                          className="mt-5 h-10 px-7 text-sm font-semibold rounded-xl shadow-sm ring-2 ring-primary/25 ring-offset-2 ring-offset-background"
                        >
                          <Download className="h-4 w-4 mr-1.5" />
                          {actionPending === 'open-ui'
                            ? t('正在打开萤核AI引擎...')
                            : t('配置萤核AI引擎')}
                        </Button>
                        {snapshot?.totalModelCount != null && snapshot.totalModelCount > 0 && (
                          <p className="text-[11px] text-muted-foreground/80 mt-2.5">
                            {`${t('已安装模型')}：0 / ${snapshot.totalModelCount} ${t('个可用')}`}
                          </p>
                        )}
                      </div>
                    ) : (
                      /* 3列布局：左2列为宽字段（计算引擎/当前模型），右1列为窄字段（已安装模型/引擎健康状况） */
                      <div className="grid grid-cols-3 gap-2.5">
                        {/* 第一行：计算引擎（宽）+ 已安装模型（窄） */}
                        <div className="col-span-2 flex flex-col gap-1 p-3 bg-muted/20 border border-border/50 rounded-xl hover:bg-muted/30 transition-colors">
                          <span className="text-[11px] font-medium text-muted-foreground">
                            {t('计算引擎')}
                          </span>
                          <span
                            className="text-xs font-semibold truncate"
                            title={formatBackendLabel(snapshot?.backend) || undefined}
                          >
                            {snapshot?.backend
                              ? `${formatBackendLabel(snapshot.backend)}${snapshot?.raw?.hardware?.gpu_name ? ` · ${snapshot.raw.hardware.gpu_name}` : ''}`
                              : snapshot?.connected
                                ? t('未知')
                                : t('离线')}
                          </span>
                        </div>
                        <div className="col-span-1 flex flex-col gap-1 p-3 bg-muted/20 border border-border/50 rounded-xl hover:bg-muted/30 transition-colors">
                          <span className="text-[11px] font-medium text-muted-foreground">
                            {t('已安装模型')}
                          </span>
                          <span className="text-xs font-semibold">
                            {snapshot?.modelCount != null
                              ? `${snapshot.modelCount} / ${snapshot.totalModelCount ?? 33} ${t('个可用')}`
                              : '—'}
                          </span>
                        </div>
                        {/* 第二行：当前模型（宽）+ 引擎健康状况（窄） */}
                        <div className="col-span-2 flex flex-col gap-1 p-3 bg-muted/20 border border-border/50 rounded-xl hover:bg-muted/30 transition-colors">
                          <span className="text-[11px] font-medium text-muted-foreground">
                            {/* 精简标签，去掉"（引擎侧只读）"冗余说明 */}
                            {t('当前模型')}
                          </span>
                          <span
                            className="text-xs font-semibold truncate"
                            title={snapshot?.model || undefined}
                          >
                            {/* 优先取规范模型友好名称（内置模型库/映射表/智能美化），无模型统一显示 — */}
                            {(snapshot as any)?.activeModel ||
                              formatFriendlyModelName(snapshot?.modelName, snapshot?.model)}
                          </span>
                        </div>
                        <div className="col-span-1 flex flex-col gap-1 p-3 bg-muted/20 border border-border/50 rounded-xl hover:bg-muted/30 transition-colors">
                          <span className="text-[11px] font-medium text-muted-foreground">
                            {t('引擎健康状况')}
                          </span>
                          <span className="text-xs font-semibold">
                            {circuit ? (
                              <Badge
                                className={`font-semibold px-2 py-0.5 text-[11px] rounded-full border ${
                                  circuit.tone === 'red'
                                    ? 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20'
                                    : circuit.tone === 'yellow'
                                      ? 'bg-yellow-500/10 text-yellow-700 dark:text-yellow-500 border-yellow-500/20'
                                      : 'bg-green-500/10 text-green-700 dark:text-green-500 border-green-500/20'
                                }`}
                              >
                                {circuit.text}
                              </Badge>
                            ) : (
                              '—'
                            )}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 部署信息底部微条：仅开发模式展示路径，生产模式隐藏 */}
                  {snapshot?.devMode && (
                    <div className="flex items-center gap-2 px-5 py-2.5 bg-muted/15 border-t border-border/40 text-xs text-muted-foreground">
                      <Box className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0" />
                      <span className="font-mono text-[11px] truncate">
                        {snapshot?.available
                          ? snapshot?.exePath || t('引擎二进制已部署')
                          : t('未检测到引擎二进制，在线分析由检索式引擎自动兜底。')}
                      </span>
                    </div>
                  )}
                </Card>
              ) : (
                /* 未连接提示卡：唯一行动点为聚焦主按钮「打开萤核AI引擎」（ensureRunning → openUI 单入口） */
                <Card className="border-border/80 shadow-xs rounded-2xl bg-card overflow-hidden">
                  <div className="p-5 flex items-start gap-3.5">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary border border-primary/20">
                      <Zap className="h-[18px] w-[18px]" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <Label className="text-sm font-semibold">{t('萤核AI引擎未连接')}</Label>
                      <p className="text-xs text-muted-foreground font-normal mt-1 leading-relaxed">
                        {snapshot?.available
                          ? t('萤核AI引擎当前没有运行。点击下方按钮会自动启动引擎并打开引擎窗口。')
                          : t(
                              '未检测到萤核AI引擎程序，请确认应用安装完整后重试；点击下方按钮会再次尝试启动。'
                            )}
                      </p>
                      <Button
                        ref={openEngineBtnRef}
                        size="sm"
                        className="mt-3.5 h-8 text-xs font-medium"
                        disabled={actionPending !== null}
                        onClick={() => runAction('open-engine', openEngineFlow)}
                      >
                        <Power className="h-3.5 w-3.5 mr-1" />
                        {actionPending === 'open-engine' ? t('启动中...') : t('打开萤核AI引擎')}
                      </Button>
                    </div>
                  </div>
                  {/* 未连接底部信息条：仅开发模式展示路径，生产模式隐藏 */}
                  {snapshot?.devMode && (
                    <div className="flex items-center gap-2 px-5 py-2.5 bg-muted/15 border-t border-border/40 text-xs text-muted-foreground">
                      <Box className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0" />
                      <span className="font-mono text-[11px] truncate">
                        {snapshot?.available
                          ? snapshot?.exePath || t('引擎二进制已部署')
                          : t('未检测到引擎二进制')}
                      </span>
                    </div>
                  )}
                </Card>
              )}

              {/* 本地 AI 引擎显存大白话仪表盘 */}
              <VramArbiterMeterCard />

              {/* 基础AI引擎保底提示卡 */}
              <Card className="p-4 border-border/60 shadow-xs rounded-xl bg-muted/10">
                <div className="flex items-start gap-3">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-500 border border-amber-500/20 mt-0.5">
                    <CircleAlert className="h-4 w-4" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <Label className="text-xs font-semibold text-foreground/90">
                      {t('检索式引擎自动兜底')}
                    </Label>
                    <p className="text-xs text-muted-foreground font-normal mt-1 leading-relaxed">
                      {t(
                        '当生成式引擎（萤核引擎或云端）连续分析失败或未连接时，分析流水线将静默降级到检索式引擎纯本地通道，确保文件仍可获得智能命名与标签，不会出现用户可见失败。'
                      )}
                      {/* 最近异常仅在未连接时展示：已连接后历史启动超时等信息不再打扰用户 */}
                      {!engineConnected && snapshot?.lastError && (
                        <span className="block mt-1.5 text-xs text-red-600/90 dark:text-red-400/90 font-mono">
                          {t('最近异常')}: {snapshot.lastError}
                        </span>
                      )}
                    </p>
                  </div>
                </div>
              </Card>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
