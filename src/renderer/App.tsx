import './material-icons.css'
import './styles.css'

import { LogCategory, logger } from '@firefly/shared'
import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { cn } from './lib/utils'
import { ToastContainer, toast } from './components/common/Toast'

import { AIClassificationHandler } from './components/ai/AIClassificationHandler'
import { QueueSplitPanel } from './components/analysis/QueueSplitPanel'
import { ErrorBoundary } from './components/common/ErrorBoundary'
import { SettingsCategory, AIServiceStatus } from '@firefly/types'
import { Footer } from './components/common/Footer'
import { RealDirectory } from './components/file-explorer/RealDirectory'
import { AnalyzedDirectory } from './components/file-explorer/AnalyzedDirectory/index'
import { VirtualDirectory } from './components/file-explorer/VirtualDirectory/index'
import { PreviewOverlay } from './components/file-explorer/PreviewOverlay'
import { SplitPreviewPanel } from './components/file-explorer/SplitPreviewPanel'
import { Organize } from './components/file-explorer/Organize/index'
import { GlobalSearchOverlay } from './components/file-explorer/GlobalSearchOverlay'
import { usePluginCenterStore } from './stores/plugin-center-store'
import { useFirstAnalyzedAutoJump } from './hooks/useFirstAnalyzedAutoJump'
import { WelcomeWizard } from './components/welcome/WelcomeWizard'
import { resolveWelcomeGateState, type WelcomeGateModuleLike } from './lib/welcome-gate'
import { shouldRequireAlightOaPasscode } from './lib/community-audience'
// PRD-0044（S5）：InitialSetupOverlay / GpuDriverOverlay / ModelDownloadProgress / use-model-download
// 等模型下载与本地切换残留 UI 已随「模型激活归萤核AI引擎独占」整体清退
import { LicenseGateway } from './components/license/LicenseGateway'
import { i18nScope, t } from '@app/languages'
import { getEditionPolicy } from '../shared/edition/index'
import { applyLangFamilyAttribute } from './lib/lang-family'
import { useAppRegion, refreshAppRegionState, getAppRegion } from './lib/app-region'
import {
  computeStartupGateFlags,
  deriveAuthGateProps,
  nextHydrationFailedReason,
  runSharedRegionProbe,
  reduceAuthGateSession,
  resetAuthGateRuntime,
  resolveHydrationTimeoutMs,
  setAuthGateRuntime,
  shouldAutoRecoverHydrationFailure,
  shouldRequireDeviceLogin,
  shouldTriggerStartupProbe,
  RENDERER_PROBE_TIMEOUT_MS,
  type AuthGateAction,
  type AuthGateIntent,
  type AuthGateSession,
  type HydrationFailedReason,
  type RendererProbeOutcome
} from './lib/region-startup-gate'
import { continueCreateWorkspaceAfterAuth } from './hooks/useCreateWorkspaceDirectory'
import { openMarketingPricingUrl } from './lib/marketing-link'
import { useAIModelStore } from './stores/app-store'
import { useModelStore } from './stores/model-store'
import {
  useAIServiceInitialization,
  useAIServiceStore,
  isModelSwitchingActive
} from './stores/ai-service-store'
import { useAnalysisQueueStore } from './stores/analysis-queue-store'
import { useEngineStore } from './stores/engine-store'
import { createPushFirstFallback, isSettledAIStatus } from './lib/push-first-fallback'
import { useSettingsStore } from './stores/settings-store'
import { useTheme } from './components/ui/theme-provider'
import { useInvitation } from './hooks/useInvitation'
import { useAnalyzedDirectoryStore } from './stores/analyzed-directory-store'
import { useVirtualDirectoryStore } from './stores/virtual-directory-store'
import { usePreviewOverlayStore } from './stores/preview-overlay-store'
import { useExternalInspectStore } from './stores/external-inspect-store'
import { useOrganizeStore } from './stores/organize-store'
import { PAGE_IDS } from './constants/page-ids'
import { useTierStore } from './stores/tier-store'
import { DeviceBindModal } from './components/tier/DeviceBindModal'
import { UpdateNotification } from './components/update/UpdateNotification'
import { DatabaseQuarantineDialog } from './components/common/DatabaseQuarantineDialog'
import type { FsAccessDeniedPayload } from '../shared/types/update-state'
import { CrossRegionNoticeBanner } from './components/common/CrossRegionNoticeBanner'
import {
  reportRendererStartupMark,
  reportRendererStartupMarkAfterPaint
} from './lib/startup-timeline'
import { LazyMount } from '@pro/perf/lazy-mount'
import {
  loadWorkspaceSettingsDialog,
  prefetchWorkspaceSettingsDialog
} from './lib/workspace-settings-prefetch'
import {
  loadPluginCenterOverlay,
  prefetchPluginCenterOverlay,
  loadSystemSettingsDialog,
  prefetchSystemSettingsDialog
} from './lib/plugin-and-system-settings-prefetch'
import { ViewVisibilityContext, useViewVisible } from './lib/view-visibility'
// PRD-0044（S5 提前摘除）：模型激活确认对话框删除，AlertDialog/buttonVariants 导入随之下线

// R-05：低频非门禁弹窗 LazyMount 异步加载器与开合自订阅 hook（模块级稳定引用，
// 保证 React.lazy 缓存与 hook 调用顺序稳定；isOpen 订阅落在 LazyMount 边界而非 App 根）。
// 硬性排除项（DeviceBindModal / LicenseGateway / WelcomeWizard / GlobalSearchOverlay）保持静态引入。
const loadFirecoresRulesDialog = () =>
  import('./components/tier/FirecoresRulesDialog').then(m => ({ default: m.FirecoresRulesDialog }))
const useRulesOpen = () => useTierStore(s => s.isRulesOpen)
const loadUpgradeAccountDialog = () =>
  import('./components/tier/UpgradeAccountDialog').then(m => ({ default: m.UpgradeAccountDialog }))
const useUpgradeOpen = () => useTierStore(s => s.isUpgradeOpen)
const useSystemSettingsOpen = () => useSettingsStore(s => s.isSystemSettingsOpen)
const SYSTEM_SETTINGS_LOADING_FALLBACK = (
  <div
    data-testid="system-settings-loading-backdrop"
    className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
    aria-busy="true"
  >
    <div className="h-8 w-8 rounded-full border-2 border-primary border-t-transparent animate-spin" />
  </div>
)
const useWorkspaceSettingsOpen = () => useSettingsStore(s => s.isWorkspaceSettingsOpen)
const WORKSPACE_SETTINGS_LOADING_FALLBACK = (
  <div
    data-testid="workspace-settings-loading-backdrop"
    className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
    aria-busy="true"
  >
    <div className="h-8 w-8 rounded-full border-2 border-primary border-t-transparent animate-spin" />
  </div>
)
const loadAnalysisQueueModal = () =>
  import('./components/analysis/AnalysisQueueModal').then(m => ({ default: m.AnalysisQueueModal }))
const useQueueModalOpen = () => useAnalysisQueueStore(s => s.showModal)
const loadExtensionReconciliationDialog = () =>
  import('./components/analysis/ExtensionReconciliationDialog').then(m => ({
    default: m.ExtensionReconciliationDialog
  }))
const useReconciliationOpen = () => useAnalysisQueueStore(s => s.showReconciliationDialog)
const loadAnalysisConfirmModal = () =>
  import('./components/analysis/AnalysisConfirmModal').then(m => ({
    default: m.AnalysisConfirmModal
  }))
const useConfirmModalOpen = () => useAnalysisQueueStore(s => s.showConfirmModal)
const loadAIServiceErrorDialog = () =>
  import('./components/ai/AIServiceErrorDialog').then(m => ({ default: m.AIServiceErrorDialog }))
const useAIErrorDialogOpen = () => useAIServiceStore(s => s.isErrorDialogOpen)
const usePluginCenterOpen = () => usePluginCenterStore(s => s.isOverlayOpen)
const PLUGIN_CENTER_LOADING_FALLBACK = (
  <div
    data-testid="plugin-center-loading-backdrop"
    className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
    aria-busy="true"
  >
    <div className="h-8 w-8 rounded-full border-2 border-primary border-t-transparent animate-spin" />
  </div>
)

// R-11：/queue-window 独立入口懒加载（独立异步 chunk，主窗口首屏不承载队列窗代码）
const QueueWindowPageLazy = lazy(() =>
  import('./components/analysis/QueueWindowPage').then(m => ({ default: m.QueueWindowPage }))
)

// 根部解耦：四主视图 React.memo，App 根状态（授权/启动阶段等）更新不再波及已挂载视图
const MemoOrganize = React.memo(Organize)
const MemoRealDirectory = React.memo(RealDirectory)
const MemoAnalyzedDirectory = React.memo(AnalyzedDirectory)
const MemoVirtualDirectory = React.memo(VirtualDirectory)

/**
 * R-23：KeepAlive 视图包装层。pathname 门禁与 200ms 过渡动画保持不变；
 * 经 ViewVisibilityContext 向后代广播可见性，隐藏视图时置位 inert 并主动 blur 残留焦点，
 * 避免 Chrome/WAI-ARIA 触发 "Blocked aria-hidden on an element because its descendant retained focus"。
 */
const KeepAlivePaneBody: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const visible = useViewVisible()
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    el.inert = !visible
    if (!visible) {
      const active = document.activeElement
      if ((active instanceof HTMLElement || active instanceof SVGElement) && el.contains(active)) {
        active.blur()
      }
    }
  }, [visible])

  return (
    <div
      ref={containerRef}
      inert={!visible}
      className={cn(
        'absolute inset-0 flex flex-col overflow-hidden transition-opacity duration-200',
        visible ? 'opacity-100 z-10' : 'opacity-0 pointer-events-none z-0'
      )}
    >
      {children}
    </div>
  )
}

const KeepAlivePane: React.FC<{ visible: boolean; children: React.ReactNode }> = ({
  visible,
  children
}) => (
  <ViewVisibilityContext.Provider value={visible}>
    <KeepAlivePaneBody>{children}</KeepAlivePaneBody>
  </ViewVisibilityContext.Provider>
)

type StartupPhase = 'determining' | 'setup' | 'config' | 'licensing' | 'initializing' | 'ready'

const App: React.FC = () => {
  const editionPolicy = getEditionPolicy()
  const hasVirtualDirectory = editionPolicy.hasCapability('virtual_directory')
  const hasOrganize = editionPolicy.hasCapability('organize')
  const hasPluginCenter = editionPolicy.hasCapability('plugin_center')
  const hasCloudAccount = editionPolicy.hasCapability('cloud_account')
  const hasLicense = editionPolicy.hasCapability('license')
  const hasGenerativeLlm = editionPolicy.hasCapability('generative_llm')

  // Initialize invitation system
  useInvitation()

  // R-20/R-05：整店订阅改精确 selector；弹窗显隐完全由 AuthGateSession 单一受控状态机驱动
  const rulesDefaultTab = useTierStore(s => s.rulesDefaultTab)
  const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)

  const location = useLocation()
  const currentPath = location.pathname
  const navigate = useNavigate()

  useEffect(() => {
    useExternalInspectStore.getState().setCurrentRoutePath(currentPath)
  }, [currentPath])

  useEffect(() => {
    document.title = hasOrganize ? t('萤核智能文件夹') : t('萤核千寻')
  }, [hasOrganize])

  useEffect(() => {
    if (
      (!hasOrganize && currentPath === '/organize') ||
      (!hasVirtualDirectory && currentPath.startsWith('/virtual-directory'))
    ) {
      navigate('/analyzed-directory', { replace: true })
    }
  }, [hasOrganize, hasVirtualDirectory, currentPath, navigate])

  // Keep-Alive 状态：记录组件是否已经挂载过
  const [hasMountedReal, setHasMountedReal] = useState(false)
  const [hasMountedAnalyzed, setHasMountedAnalyzed] = useState(false)
  const [hasMountedOrganize, setHasMountedOrganize] = useState(false)
  const [hasMountedVirtual, setHasMountedVirtual] = useState(false)
  const [licenseInfo, setLicenseInfo] = useState<{
    status: string
    error?: string
    canOffline?: boolean
    source?: string
  } | null>(null)
  const licenseInfoRef = useRef(licenseInfo)
  licenseInfoRef.current = licenseInfo

  const regionState = useAppRegion()
  const [probeOutcome, setProbeOutcome] = useState<RendererProbeOutcome | null>(null)
  const [authSession, setAuthSession] = useState<AuthGateSession>({ mode: 'idle' })
  const authSessionRef = useRef<AuthGateSession>(authSession)
  authSessionRef.current = authSession

  const [workspaceDirsHydrated, setWorkspaceDirsHydrated] = useState(false)
  const [licenseStatusHydrated, setLicenseStatusHydrated] = useState(false)
  const [hydrationFailed, setHydrationFailed] = useState(false)
  const hydrationFailedRef = useRef(hydrationFailed)
  const [hydrationFailedReason, setHydrationFailedReason] = useState<HydrationFailedReason>('none')
  const hydrationFailedReasonRef = useRef<HydrationFailedReason>(hydrationFailedReason)

  // 水合失败状态与原因双写薄封装：全文件所有水合失败读写点统一经此收敛，由两封装独占 ref 写入以消除并发渲染回滚
  const applyHydrationFailure = useCallback((event: 'timeout' | 'error') => {
    const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, event)
    hydrationFailedReasonRef.current = nextReason
    setHydrationFailedReason(nextReason)
    hydrationFailedRef.current = true
    setHydrationFailed(true)
  }, [])

  const resetHydrationFailure = useCallback(() => {
    const nextReason = nextHydrationFailedReason(hydrationFailedReasonRef.current, 'reset')
    hydrationFailedReasonRef.current = nextReason
    setHydrationFailedReason(nextReason)
    hydrationFailedRef.current = false
    setHydrationFailed(false)
  }, [])
  const [hydrationAttempt, setHydrationAttempt] = useState(1)
  const hydrationAttemptRef = useRef(hydrationAttempt)
  hydrationAttemptRef.current = hydrationAttempt
  const [isRetryingHydration, setIsRetryingHydration] = useState(false)
  const isRetryingHydrationRef = useRef(false)
  const [sessionLoggedOutOrUnbound, setSessionLoggedOutOrUnbound] = useState(false)

  const [isRetryingStartup, setIsRetryingStartup] = useState(false)
  const hasStartedProbeRef = useRef(false)
  const isAppMountedRef = useRef(true)

  const dispatchAuthGate = useCallback((action: AuthGateAction) => {
    setAuthSession(prev => {
      const next = reduceAuthGateSession(prev, action, {
        hydrationFailed: hydrationFailedRef.current
      })
      authSessionRef.current = next
      return next
    })
  }, [])

  const consumeAuthContinuationIntent = useCallback(
    (intent: AuthGateIntent | undefined) => {
      if (!intent) return
      if (intent.kind === 'create_workspace') {
        void continueCreateWorkspaceAfterAuth(intent.dirType, {
          navigate: path => navigate(path)
        })
      }
    },
    [navigate]
  )

  const openOptionalAuth = useCallback(
    (intent: AuthGateIntent, preferredView?: 'online' | 'offline') => {
      if (hydrationFailedRef.current) return
      const initialView: 'online' | 'offline' =
        intent.kind === 'purchase'
          ? 'online'
          : (preferredView ?? (probeOutcome?.online === false ? 'offline' : 'online'))
      dispatchAuthGate({ type: 'OPEN_OPTIONAL', intent, view: initialView })

      // 探索态点击建目录：非 env 锁定且尚无探针缓存时后台探测；
      // 未激活 app_env_file 放开全 intent.kind（login / purchase / create_workspace）在无缓存或上次超时/离线时补发非阻断探针
      // （仅 create_workspace 保留离线切 offline 视图语义）
      const isUnactivatedAppEnv =
        regionState.source === 'app_env_file' && !regionState.activationEstablished
      const shouldProbeUnconfirmedWorkspace =
        intent.kind === 'create_workspace' &&
        !regionState.confirmed &&
        regionState.source !== 'env_override' &&
        probeOutcome == null
      const shouldProbeUnactivatedAppEnv =
        isUnactivatedAppEnv &&
        (probeOutcome == null || probeOutcome.timedOut || !probeOutcome.online)

      if (
        (shouldProbeUnconfirmedWorkspace || shouldProbeUnactivatedAppEnv) &&
        window.electronAPI?.region?.probe
      ) {
        const probeApi = window.electronAPI.region.probe
        const forceProbe = shouldProbeUnactivatedAppEnv
        void runSharedRegionProbe(() => (forceProbe ? probeApi({ force: true }) : probeApi()), {
          timeoutMs: RENDERER_PROBE_TIMEOUT_MS,
          force: forceProbe
        }).then(outcome => {
          if (!isAppMountedRef.current) return
          setProbeOutcome(outcome)
          if (!outcome.online && intent.kind === 'create_workspace') {
            dispatchAuthGate({
              type: 'SWITCH_VIEW',
              view: 'offline',
              onlyIfIntentKind: 'create_workspace',
              onlyIfCurrentView: 'online'
            })
          }
        })
      }
    },
    [
      dispatchAuthGate,
      probeOutcome,
      regionState.activationEstablished,
      regionState.confirmed,
      regionState.source
    ]
  )

  useEffect(() => {
    isAppMountedRef.current = true
    return () => {
      isAppMountedRef.current = false
    }
  }, [])

  const tierCanOffline = useTierStore(s => s.computed_limits?.can_offline === true)

  useEffect(() => {
    if (licenseInfo?.status === 'AUTHORIZED' && licenseInfo.canOffline !== tierCanOffline) {
      setLicenseInfo(prev => (prev ? { ...prev, canOffline: tierCanOffline } : prev))
    }
  }, [licenseInfo?.status, licenseInfo?.canOffline, tierCanOffline])

  // 订阅主进程文件系统访问被拒通知（Windows 受控文件夹 / Flatpak 沙箱权限降级提示）
  // 挂载在 App 根组件，确保欢迎页、工作区设置、目录选择器及各视图下均不漏收
  useEffect(() => {
    const unsubscribe = window.electronAPI?.onFsAccessDenied?.((payload: FsAccessDeniedPayload) => {
      if (payload?.code !== 'FS_ACCESS_DENIED') return
      if (payload.channel === 'flatpak') {
        toast.warning(
          t('无法访问主目录以外的路径，请在 Flatpak 权限中单独授权该目录'),
          6000,
          'fs-access-denied'
        )
        return
      }
      const platform = window.electronAPI?.utils?.getPlatform?.()
      if (payload.channel === 'msix' || platform === 'win32') {
        toast.warning(
          t('无法访问该目录，请检查文件夹权限或在 Windows 安全中心允许本应用访问受控文件夹'),
          6000,
          'fs-access-denied'
        )
      }
    })
    return () => {
      unsubscribe?.()
    }
  }, [])

  // 订阅主进程后台授权状态变更推送（ST-P0-3：LOCAL_GRACE_PENDING → 云端 AUTHORIZED / UNAUTHORIZED 实时校正）
  useEffect(() => {
    const unsubscribe = window.electronAPI?.license?.onStatusChanged?.(async (nextResult: any) => {
      if (!nextResult) return
      let canOffline = false
      if (nextResult.status === 'AUTHORIZED') {
        try {
          await useTierStore.getState().fetchProfile()
          canOffline = useTierStore.getState().computed_limits?.can_offline === true
        } catch (err) {
          logger.warn(LogCategory.RENDERER, '[App] 授权转正后刷新 tier 配额失败:', err)
        }
      }
      setLicenseInfo({ ...nextResult, canOffline })
    })
    return () => {
      unsubscribe?.()
    }
  }, [])

  // 失败封闭（fail-closed）检测当前设备是否需要唤起在线登录弹窗：
  // 企业离线授权放行；其余场景仅当区域已确认且云端明确确认已绑定 + 持有有效设备令牌 + 无挂起会话才放行
  const evaluateRequiresDeviceLogin = useCallback(
    async (licenseSource?: string | null): Promise<boolean> => {
      if (licenseSource === 'offline_file') {
        return false
      }
      if (!regionState.confirmed) {
        return true
      }
      if (!window.electronAPI?.deviceBind?.getStatus) {
        return true
      }
      try {
        const [res, hasSession, unseatedRes] = await Promise.all([
          window.electronAPI.deviceBind.getStatus(),
          window.electronAPI.deviceBind.hasActiveBindSession
            ? window.electronAPI.deviceBind.hasActiveBindSession()
            : Promise.resolve(false),
          window.electronAPI.deviceBind.getUnseatedSession
            ? window.electronAPI.deviceBind.getUnseatedSession()
            : Promise.resolve({ unseated: false })
        ])
        return shouldRequireDeviceLogin({
          regionConfirmed: regionState.confirmed,
          licenseSource,
          bindSnapshot: {
            status: res,
            hasActiveBindSession: Boolean(hasSession),
            unseated: Boolean(unseatedRes?.unseated)
          }
        })
      } catch (err) {
        logger.warn(
          LogCategory.RENDERER,
          '[App] 检测设备绑定状态异常，按 fail-closed 要求登录:',
          err
        )
        return true
      }
    },
    [regionState.confirmed]
  )

  const loadDirectoriesRef = useRef<(attempt?: number) => Promise<boolean>>(async () => false)

  // 四级互斥门禁判定（Spec v1.8 §2.2）
  const [startupPhase, setStartupPhase] = useState<StartupPhase>(() => {
    // 独立窗口（预览窗/队列窗）直接就绪，跳过主窗口启动判定
    if (currentPath === '/preview-window' || currentPath === '/queue-window') return 'ready'
    if (typeof window !== 'undefined') {
      const confirmed = localStorage.getItem('languageConfirmed') === 'true'
      return confirmed ? 'initializing' : 'config'
    }
    return 'config'
  })
  const [welcomeInitialStep, setWelcomeInitialStep] = useState<1 | 2>(1)
  const [devSkipPluginGate, setDevSkipPluginGate] = useState(false)
  const startupPhaseRef = useRef<StartupPhase>(startupPhase)
  const hasDeterminedPhaseRef = useRef(false)
  const [hasDeterminedPhase, setHasDeterminedPhase] = useState(false)
  const markPhaseDetermined = useCallback(() => {
    hasDeterminedPhaseRef.current = true
    setHasDeterminedPhase(true)
  }, [])
  useEffect(() => {
    startupPhaseRef.current = startupPhase
  }, [startupPhase])

  const gateFlags = computeStartupGateFlags({
    hasDeterminedPhase,
    regionStateHydrated: regionState.hydrated,
    workspaceDirsHydrated,
    licenseStatusHydrated,
    hydrationFailed,
    regionConfirmed: regionState.confirmed,
    activationEstablished: regionState.activationEstablished,
    offlineLicenseEvidence: regionState.offlineLicenseEvidence,
    mountedDbRegion: regionState.mountedDbRegion,
    startupPhase: regionState.startupPhase,
    startupDegraded: regionState.startupDegraded,
    hasWorkspaceDirectories: workspaceDirectories.length > 0,
    isAuthenticatedBound: regionState.accountLinked,
    licenseStatus: licenseInfo?.status,
    licenseSource: licenseInfo?.source,
    sessionLoggedOutOrUnbound
  })

  const startupGateHydratedRef = useRef(gateFlags.startupGateHydrated)
  startupGateHydratedRef.current = gateFlags.startupGateHydrated
  const isGuestPreviewAllowedRef = useRef(gateFlags.isGuestPreviewAllowed)
  isGuestPreviewAllowedRef.current = gateFlags.isGuestPreviewAllowed
  const isAuthorizedFormalStateRef = useRef(gateFlags.isAuthorizedFormalState)
  isAuthorizedFormalStateRef.current = gateFlags.isAuthorizedFormalState
  const startupDegradedRef = useRef(regionState.startupDegraded)
  startupDegradedRef.current = regionState.startupDegraded
  const activationEstablishedRef = useRef(regionState.activationEstablished)
  activationEstablishedRef.current = regionState.activationEstablished
  const hasWorkspaceDirectoriesRef = useRef(workspaceDirectories.length > 0)
  hasWorkspaceDirectoriesRef.current = workspaceDirectories.length > 0
  const degradedEscapeActiveRef = useRef(false)

  const derivedGateProps = deriveAuthGateProps(authSession)

  // 新用户首次完成单文件分析后，经安全门禁与短缓冲自动跳转「已分析」页
  useFirstAnalyzedAutoJump({
    currentPath,
    startupPhase,
    isBlockingGateActive:
      hydrationFailed ||
      derivedGateProps.showLicenseGateway ||
      derivedGateProps.showDeviceBindModal ||
      derivedGateProps.showDegradedPanel,
    navigate
  })

  // 向全局渲染层桥接发布实时门禁快照（供 UserAvatarMenu 与 useCreateWorkspaceDirectory 单源消费）
  useEffect(() => {
    setAuthGateRuntime({
      session: authSession,
      isGuestPreviewAllowed: gateFlags.isGuestPreviewAllowed,
      isAuthorizedFormalState: gateFlags.isAuthorizedFormalState,
      startupGateHydrated: gateFlags.startupGateHydrated,
      hydrationFailed,
      cachedProbeView: probeOutcome == null ? null : probeOutcome.online ? 'online' : 'offline',
      dispatch: dispatchAuthGate,
      openOptionalAuth
    })
  }, [
    authSession,
    dispatchAuthGate,
    gateFlags.isAuthorizedFormalState,
    gateFlags.isGuestPreviewAllowed,
    gateFlags.startupGateHydrated,
    hydrationFailed,
    openOptionalAuth,
    probeOutcome
  ])

  useEffect(() => {
    return () => {
      resetAuthGateRuntime()
    }
  }, [])

  // 独立窗口（队列窗/预览窗）豁免主窗口门禁与水合超时；提取布尔标志避免主窗口切页触发无关 effect 重跑
  const isStandaloneGateExemptWindow =
    currentPath === '/queue-window' || currentPath === '/preview-window'

  // 冷启动水合超时兜底（IPC 10s / 主进程 running 后台拉起重服务 60s，V4.1.3 Spec §3.5 / AC-9）
  useEffect(() => {
    if (
      isStandaloneGateExemptWindow ||
      startupPhase === 'config' ||
      gateFlags.startupGateHydrated ||
      hydrationFailed
    ) {
      return
    }
    const timeoutMs = resolveHydrationTimeoutMs({
      regionStateHydrated: regionState.hydrated,
      regionConfirmed: regionState.confirmed,
      activationEstablished: regionState.activationEstablished,
      startupPhase: regionState.startupPhase
    })
    const attemptAtStart = hydrationAttempt
    const timer = window.setTimeout(() => {
      if (
        isAppMountedRef.current &&
        hydrationAttemptRef.current === attemptAtStart &&
        !startupGateHydratedRef.current &&
        !hydrationFailedRef.current
      ) {
        logger.warn(
          LogCategory.RENDERER,
          `[App] 冷启动水合超时 (startupPhase=${regionState.startupPhase ?? 'unknown'}, timeoutMs=${timeoutMs})`
        )
        applyHydrationFailure('timeout')
      }
    }, timeoutMs)
    return () => window.clearTimeout(timer)
  }, [
    applyHydrationFailure,
    gateFlags.startupGateHydrated,
    hydrationAttempt,
    hydrationFailed,
    isStandaloneGateExemptWindow,
    regionState.activationEstablished,
    regionState.confirmed,
    regionState.hydrated,
    regionState.startupPhase,
    startupPhase
  ])

  // 仅限超时态的就绪自愈：超时后若主进程随后广播 ready/degraded 使 startupGateHydrated 变为 true，
  // 自动复位并派发 HYDRATION_RETRY 进入主界面；真实 'error' 单向锁定绝不静默清除（V4.1.3 Spec §3.5 / AC-9）
  useEffect(() => {
    if (
      shouldAutoRecoverHydrationFailure({
        hydrationFailed,
        reason: hydrationFailedReason,
        startupGateHydrated: gateFlags.startupGateHydrated
      })
    ) {
      logger.info(
        LogCategory.RENDERER,
        `[App] 冷启动水合超时后主进程已就绪，自动恢复主界面 (startupPhase=${regionState.startupPhase})`
      )
      resetHydrationFailure()
      dispatchAuthGate({ type: 'HYDRATION_RETRY' })
    }
  }, [
    dispatchAuthGate,
    gateFlags.startupGateHydrated,
    hydrationFailed,
    hydrationFailedReason,
    regionState.startupPhase,
    resetHydrationFailure
  ])

  // 四级互斥门禁自动同步至 AuthGateSession 状态机（Spec v1.8 §2.2 / §2.4）
  useEffect(() => {
    if (
      isStandaloneGateExemptWindow ||
      startupPhase === 'config' ||
      !gateFlags.startupGateHydrated ||
      hydrationFailed
    ) {
      return
    }

    if (!regionState.startupDegraded) {
      degradedEscapeActiveRef.current = false
    } else if (!degradedEscapeActiveRef.current) {
      dispatchAuthGate({
        type: 'PREEMPT_MANDATORY',
        reason: 'database_degraded',
        view: 'online'
      })
      return
    }

    if (gateFlags.isMandatoryLogin) {
      const isExpiredOrInvalidOffline =
        !regionState.accountLinked &&
        (regionState.offlineLicenseEvidence || licenseInfo?.source === 'offline_file') &&
        licenseInfo?.status !== 'AUTHORIZED'

      if (isExpiredOrInvalidOffline) {
        dispatchAuthGate({
          type: 'LICENSE_HARD_BLOCK',
          view: 'offline'
        })
        return
      }

      const defaultView: 'online' | 'offline' =
        probeOutcome?.online === false ? 'offline' : 'online'
      const reason = sessionLoggedOutOrUnbound
        ? 'device_unbound'
        : workspaceDirectories.length > 0
          ? 'has_workspace'
          : 'has_ever_logged_in'
      dispatchAuthGate({
        type: 'PREEMPT_MANDATORY',
        reason,
        view: defaultView
      })
      return
    }

    if (gateFlags.isAuthorizedFormalState) {
      const currentSession = authSessionRef.current
      const pendingIntent =
        currentSession.mode === 'optional'
          ? currentSession.intent
          : currentSession.mode === 'mandatory' && currentSession.reason !== 'database_degraded'
            ? currentSession.pendingIntent
            : undefined
      if (currentSession.mode !== 'idle') {
        setSessionLoggedOutOrUnbound(false)
        dispatchAuthGate({ type: 'GATE_RECONCILED', isAuthorizedFormalState: true })
        void useTierStore
          .getState()
          .syncFromCloud()
          .catch(() => {})
        if (pendingIntent) {
          consumeAuthContinuationIntent(pendingIntent)
        }
      }
    }
  }, [
    consumeAuthContinuationIntent,
    dispatchAuthGate,
    gateFlags.isAuthorizedFormalState,
    gateFlags.isMandatoryLogin,
    gateFlags.startupGateHydrated,
    hydrationFailed,
    isStandaloneGateExemptWindow,
    licenseInfo?.source,
    licenseInfo?.status,
    probeOutcome?.online,
    regionState.accountLinked,
    regionState.offlineLicenseEvidence,
    regionState.startupDegraded,
    sessionLoggedOutOrUnbound,
    startupPhase,
    workspaceDirectories.length
  ])

  // 首次启动时检测当前设备是否已绑定账号（探索态、水合未完、水合失败、降级态均首行短路）
  useEffect(() => {
    if (
      !gateFlags.startupGateHydrated ||
      hydrationFailed ||
      gateFlags.isGuestPreviewAllowed ||
      regionState.startupDegraded
    ) {
      return
    }
    if (licenseInfo?.source === 'offline_file' && licenseInfo?.status === 'AUTHORIZED') {
      return
    }
    if (licenseInfo?.status !== 'AUTHORIZED') {
      return
    }
    let isMounted = true
    const checkBind = async () => {
      if (!window.electronAPI?.deviceBind?.getStatus) {
        return
      }
      const requiresLogin = await evaluateRequiresDeviceLogin(licenseInfo?.source)
      if (
        isMounted &&
        requiresLogin &&
        !hydrationFailedRef.current &&
        !isGuestPreviewAllowedRef.current &&
        !startupDegradedRef.current
      ) {
        dispatchAuthGate({
          type: 'PREEMPT_MANDATORY',
          reason: 'has_ever_logged_in',
          view: 'online'
        })
      }
    }
    void checkBind()

    return () => {
      isMounted = false
    }
  }, [
    dispatchAuthGate,
    evaluateRequiresDeviceLogin,
    gateFlags.isGuestPreviewAllowed,
    gateFlags.startupGateHydrated,
    hydrationFailed,
    licenseInfo?.source,
    licenseInfo?.status,
    regionState.accountLinked,
    regionState.activationEstablished,
    regionState.startupDegraded,
    workspaceDirectories.length
  ])

  // 无条件独立监听 firefly:device-unbound（豁免未完成水合、探索态、水合失败及有效离线授权文件）
  useEffect(() => {
    const handleDeviceUnbound = () => {
      if (!startupGateHydratedRef.current) return
      if (hydrationFailedRef.current) return
      if (isGuestPreviewAllowedRef.current) return
      if (!activationEstablishedRef.current && !hasWorkspaceDirectoriesRef.current) return
      if (
        licenseInfoRef.current?.source === 'offline_file' &&
        licenseInfoRef.current?.status === 'AUTHORIZED'
      ) {
        return
      }
      setSessionLoggedOutOrUnbound(true)
      dispatchAuthGate({
        type: 'PREEMPT_MANDATORY',
        reason: 'device_unbound',
        view: 'online'
      })
    }
    window.addEventListener('firefly:device-unbound', handleDeviceUnbound)
    return () => {
      window.removeEventListener('firefly:device-unbound', handleDeviceUnbound)
    }
  }, [dispatchAuthGate])

  // 离线授权后置交易登录唤起与 purchase:resume 自动续跳
  useEffect(() => {
    const handleOpenRegionLogin = (event: Event) => {
      if (hydrationFailedRef.current) return
      const detail = (event as CustomEvent<{ forPurchase?: boolean }>).detail
      const forPurchase = Boolean(detail?.forPurchase)
      dispatchAuthGate({
        type: 'OPEN_REGION_LOGIN',
        forPurchase,
        view: 'online'
      })
    }
    window.addEventListener('firefly:open-region-login', handleOpenRegionLogin)
    const unsubscribeResume = window.electronAPI?.purchase?.onResume?.(intent => {
      if (!intent?.action) return
      dispatchAuthGate({ type: 'PURCHASE_RESUME' })
      void openMarketingPricingUrl(intent.action as any, { skipPurchaseGuard: true })
    })
    return () => {
      window.removeEventListener('firefly:open-region-login', handleOpenRegionLogin)
      unsubscribeResume?.()
    }
  }, [dispatchAuthGate])

  const handleRetryDeferredStartup = useCallback(async () => {
    if (isRetryingStartup || hydrationFailedRef.current) return
    if (!window.electronAPI?.region?.retryDeferredStartup) return
    setIsRetryingStartup(true)
    dispatchAuthGate({ type: 'RETRY_DB_MOUNT' })
    try {
      const res = await window.electronAPI.region.retryDeferredStartup()
      if (res && res.ok === false) {
        dispatchAuthGate({ type: 'AUTH_FAILED' })
        toast.error(t('重试启动失败，请稍后再试'))
        return
      }
      await refreshAppRegionState()
      // 强制重水合工作目录后再允许路由收敛，防止旧空数组制造老用户假阴性（Spec v1.8 §2.1）
      setWorkspaceDirsHydrated(false)
      const dirsReloaded = await loadDirectoriesRef.current(hydrationAttemptRef.current)
      if (!dirsReloaded) {
        dispatchAuthGate({ type: 'AUTH_FAILED' })
        toast.error(t('恢复工作目录列表失败，请重试'))
        return
      }
      const nextRegion = await refreshAppRegionState()
      if (nextRegion?.startupDegraded) {
        dispatchAuthGate({ type: 'AUTH_FAILED' })
        toast.error(t('重试启动失败，请稍后再试'))
        return
      }
      degradedEscapeActiveRef.current = false
      const latestDirs = useVirtualDirectoryStore.getState().workspaceDirectories
      const currentSession = authSessionRef.current
      const pendingIntent =
        currentSession.mode === 'mandatory'
          ? currentSession.pendingIntent
          : currentSession.mode === 'optional'
            ? currentSession.intent
            : undefined
      const nextFlags = computeStartupGateFlags({
        hasDeterminedPhase: true,
        regionStateHydrated: nextRegion?.hydrated ?? true,
        workspaceDirsHydrated: true,
        licenseStatusHydrated: true,
        hydrationFailed: false,
        regionConfirmed: nextRegion?.confirmed ?? regionState.confirmed,
        activationEstablished:
          nextRegion?.activationEstablished ?? regionState.activationEstablished,
        offlineLicenseEvidence:
          nextRegion?.offlineLicenseEvidence ?? regionState.offlineLicenseEvidence,
        mountedDbRegion: nextRegion?.mountedDbRegion ?? regionState.mountedDbRegion,
        startupPhase: nextRegion?.startupPhase ?? regionState.startupPhase,
        startupDegraded: false,
        hasWorkspaceDirectories: latestDirs.length > 0,
        isAuthenticatedBound: nextRegion?.accountLinked ?? regionState.accountLinked,
        licenseStatus: licenseInfoRef.current?.status,
        licenseSource: licenseInfoRef.current?.source,
        sessionLoggedOutOrUnbound
      })
      if (nextFlags.isMandatoryLogin) {
        const isExpiredOffline =
          !(nextRegion?.accountLinked ?? regionState.accountLinked) &&
          ((nextRegion?.offlineLicenseEvidence ?? regionState.offlineLicenseEvidence) ||
            licenseInfoRef.current?.source === 'offline_file') &&
          licenseInfoRef.current?.status !== 'AUTHORIZED'
        dispatchAuthGate({
          type: 'PREEMPT_MANDATORY',
          reason: isExpiredOffline
            ? 'license_hard_block'
            : sessionLoggedOutOrUnbound
              ? 'device_unbound'
              : latestDirs.length > 0
                ? 'has_workspace'
                : 'has_ever_logged_in',
          view: isExpiredOffline
            ? 'offline'
            : probeOutcome?.online === false
              ? 'offline'
              : 'online',
          forceReplaceReason: true,
          ...(pendingIntent ? { pendingIntent } : {})
        })
        return
      }
      dispatchAuthGate({ type: 'AUTH_COMPLETED' })
      if (pendingIntent) {
        consumeAuthContinuationIntent(pendingIntent)
      }
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[App] 重试后台服务启动失败:', err)
      dispatchAuthGate({ type: 'AUTH_FAILED' })
      toast.error(t('重试启动失败，请稍后再试'))
    } finally {
      setIsRetryingStartup(false)
    }
  }, [
    consumeAuthContinuationIntent,
    dispatchAuthGate,
    isRetryingStartup,
    probeOutcome?.online,
    regionState.accountLinked,
    regionState.activationEstablished,
    regionState.confirmed,
    regionState.mountedDbRegion,
    regionState.offlineLicenseEvidence,
    regionState.startupPhase,
    sessionLoggedOutOrUnbound
  ])

  const handleDeviceBindOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        const current = authSessionRef.current
        if (current.mode === 'optional' && current.phase === 'editing') {
          if (current.intent.kind === 'purchase' && !regionState.accountLinked) {
            toast.info(t('购买道具需要先登录账号'))
          }
          dispatchAuthGate({ type: 'CANCEL' })
        }
      }
    },
    [dispatchAuthGate, regionState.accountLinked]
  )

  const handleOnlineLoginSuccess = useCallback(async () => {
    const current = authSessionRef.current
    const intent =
      current.mode === 'optional'
        ? current.intent
        : current.mode === 'mandatory'
          ? current.pendingIntent
          : undefined
    degradedEscapeActiveRef.current = false
    setSessionLoggedOutOrUnbound(false)
    try {
      await refreshAppRegionState()
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[App] 登录成功后刷新区域状态失败:', err)
    }
    dispatchAuthGate({ type: 'AUTH_COMPLETED' })
    void useTierStore
      .getState()
      .syncFromCloud()
      .catch(() => {})
    consumeAuthContinuationIntent(intent)
  }, [consumeAuthContinuationIntent, dispatchAuthGate])

  useEffect(() => {
    if (currentPath === '/' || currentPath === '/real-directory') {
      setHasMountedReal(true)
    } else if (currentPath === '/analyzed-directory') {
      setHasMountedAnalyzed(true)
    } else if (currentPath === '/organize') {
      setHasMountedOrganize(true)
    } else if (currentPath.startsWith('/virtual-directory')) {
      setHasMountedVirtual(true)
    }
  }, [currentPath])

  // 监听托盘等触发的打开设置事件，自动调起设置弹窗并切至界面设置
  useEffect(() => {
    const cleanup = window.electronAPI?.onOpenSettings?.(() => {
      useSettingsStore.getState().openSettings(SettingsCategory.INTERFACE)
    })
    return () => {
      cleanup?.()
    }
  }, [])

  // 监听托盘菜单跳转页面路由事件
  useEffect(() => {
    const cleanup = window.electronAPI?.onNavigateRoute?.((route: string) => {
      navigate(route)
    })
    return () => {
      cleanup?.()
    }
  }, [navigate])

  // 监听深链接跳转（如 firefly://rules?tab=consumption）
  useEffect(() => {
    const handleDeepLinkPayload = async (payload: {
      url: string
      action: string
      tab?: string
      params?: Record<string, string>
    }) => {
      logger.info(LogCategory.RENDERER, '[DeepLink] 收到深链接请求:', payload)
      if (
        payload.action === 'rules' ||
        payload.action === 'consumption' ||
        payload.action === 'transactions'
      ) {
        try {
          const tierStore = useTierStore.getState()
          // 优先从云端全量同步最新资产与流水记录（降级读本地缓存）
          await Promise.all([
            tierStore.syncFromCloud().catch(() => tierStore.fetchProfile().catch(() => {})),
            tierStore.fetchConsumptionDetails().catch(() => {})
          ])
          // 打开萤火规则弹层并定位到对应 Tab（默认 consumption）
          tierStore.openRulesDialog(payload.tab || 'consumption')
        } catch (e) {
          logger.error(LogCategory.RENDERER, '[DeepLink] 处理 rules 深链接失败:', e)
        }
      }
    }

    // 1. 处理冷启动暂存的深链接
    window.electronAPI?.getPendingDeepLink?.().then(pending => {
      if (pending) {
        handleDeepLinkPayload(pending)
      }
    })

    // 2. 监听运行中的深链接事件
    const cleanup = window.electronAPI?.onDeepLink?.(payload => {
      handleDeepLinkPayload(payload)
    })

    return () => {
      cleanup?.()
    }
  }, [])

  // 同步两个 store 中的 currentWorkspaceDirectory 和 workspaceDirectories，确保所有页面数据一致
  useEffect(() => {
    const isPathEqual = (a?: string, b?: string) => {
      if (!a && !b) return true
      if (!a || !b) return false
      return (window.electronAPI?.utils?.isPathEqual || ((x: string, y: string) => x === y))(a, b)
    }

    const clearWorkspaceTransientState = () => {
      const previewStore = usePreviewOverlayStore.getState()
      previewStore.clearPreview(PAGE_IDS.REAL_DIRECTORY)
      previewStore.clearPreview(PAGE_IDS.ANALYZED_DIRECTORY)
      previewStore.clearPreview(PAGE_IDS.VIRTUAL_DIRECTORY)
      previewStore.clearPreview(PAGE_IDS.ORGANIZE)
      previewStore.clearPreview(PAGE_IDS.SEARCH_OVERLAY)
      useOrganizeStore.getState().resetOrganizeState()
    }

    let isSyncingWorkspace = false

    const unsubVirtual = useVirtualDirectoryStore.subscribe((state, prevState) => {
      if (isSyncingWorkspace) return
      isSyncingWorkspace = true
      try {
        if (state.currentWorkspaceDirectory !== prevState.currentWorkspaceDirectory) {
          if (
            !isPathEqual(
              state.currentWorkspaceDirectory?.path,
              prevState.currentWorkspaceDirectory?.path
            ) &&
            prevState.currentWorkspaceDirectory?.path
          ) {
            clearWorkspaceTransientState()
          }
          const analyzedState = useAnalyzedDirectoryStore.getState()
          if (analyzedState.currentWorkspaceDirectory !== state.currentWorkspaceDirectory) {
            analyzedState.setCurrentWorkspaceDirectory(state.currentWorkspaceDirectory)
          }
        }
        if (state.workspaceDirectories !== prevState.workspaceDirectories) {
          useAnalyzedDirectoryStore.getState().setWorkspaceDirectories(state.workspaceDirectories)
        }
      } finally {
        isSyncingWorkspace = false
      }
    })
    const unsubAnalyzed = useAnalyzedDirectoryStore.subscribe((state, prevState) => {
      if (isSyncingWorkspace) return
      isSyncingWorkspace = true
      try {
        if (state.currentWorkspaceDirectory !== prevState.currentWorkspaceDirectory) {
          if (
            !isPathEqual(
              state.currentWorkspaceDirectory?.path,
              prevState.currentWorkspaceDirectory?.path
            ) &&
            prevState.currentWorkspaceDirectory?.path
          ) {
            clearWorkspaceTransientState()
          }
          const virtualState = useVirtualDirectoryStore.getState()
          if (virtualState.currentWorkspaceDirectory !== state.currentWorkspaceDirectory) {
            virtualState.setCurrentWorkspaceDirectory(state.currentWorkspaceDirectory)
          }
        }
        if (state.workspaceDirectories !== prevState.workspaceDirectories) {
          useVirtualDirectoryStore.getState().setWorkspaceDirectories(state.workspaceDirectories)
        }
      } finally {
        isSyncingWorkspace = false
      }
    })

    // 全局初始化和更新工作目录列表监听（带 hydrationAttempt 请求代次隔离，丢弃迟到旧代次响应）
    const loadDirectories = async (attempt = hydrationAttemptRef.current): Promise<boolean> => {
      try {
        if (typeof window.electronAPI?.getAllWorkspaceDirectories === 'function') {
          const dirs = await window.electronAPI.getAllWorkspaceDirectories()
          if (attempt !== hydrationAttemptRef.current) return false
          useVirtualDirectoryStore.getState().setWorkspaceDirectories(dirs || [])
        }
        if (typeof window.electronAPI?.getCurrentWorkspaceDirectory === 'function') {
          const current = await window.electronAPI.getCurrentWorkspaceDirectory()
          if (attempt !== hydrationAttemptRef.current) return false
          useVirtualDirectoryStore.getState().setCurrentWorkspaceDirectory(current)
        }
        if (attempt === hydrationAttemptRef.current && isAppMountedRef.current) {
          setWorkspaceDirsHydrated(true)
        }
        return true
      } catch (err) {
        logger.error(LogCategory.RENDERER, '全局初始化加载工作目录列表失败:', err)
        return false
      }
    }

    loadDirectoriesRef.current = loadDirectories
    const initialLoadAttempt = hydrationAttemptRef.current
    void loadDirectories(initialLoadAttempt).then(ok => {
      if (
        !ok &&
        initialLoadAttempt === hydrationAttemptRef.current &&
        isAppMountedRef.current &&
        !startupGateHydratedRef.current
      ) {
        applyHydrationFailure('error')
      }
    })

    const unsubscribe = window.electronAPI?.onWorkspaceDirectoriesUpdated?.(() => {
      logger.info(LogCategory.RENDERER, '收到工作目录更新事件，全局更新列表并广播 DOM 事件...')
      void loadDirectories(hydrationAttemptRef.current).then(() => {
        window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
      })
    })

    return () => {
      unsubVirtual()
      unsubAnalyzed()
      if (unsubscribe) unsubscribe()
    }
  }, [applyHydrationFailure])

  const { setTheme } = useTheme()

  // Spec §2.4 / Ticket 04：欢迎向导完成且启动阶段判定落定、区域未确认（或未激活 app_env_file）时执行一次性带 2000ms 超时兜底的网络探测
  // 必须等待 hasDeterminedPhase === true，防止冷启抢跑锁死 hasStartedProbeRef 导致欢迎向导退出后漏探或误入离线页
  useEffect(() => {
    const allowAppEnvConflictProbe =
      regionState.source === 'app_env_file' && !regionState.activationEstablished
    if (
      !shouldTriggerStartupProbe({
        hasDeterminedPhase,
        regionConfirmed: regionState.confirmed,
        allowAppEnvConflictProbe,
        startupPhase,
        hasStartedProbe: hasStartedProbeRef.current
      })
    ) {
      return
    }
    const probeApi = window.electronAPI?.region?.probe
    if (!probeApi) {
      return
    }
    hasStartedProbeRef.current = true
    void runSharedRegionProbe(() => probeApi(), {
      timeoutMs: RENDERER_PROBE_TIMEOUT_MS
    }).then(outcome => {
      if (isAppMountedRef.current) {
        setProbeOutcome(outcome)
      }
    })
  }, [
    regionState.confirmed,
    regionState.source,
    regionState.activationEstablished,
    startupPhase,
    hasDeterminedPhase
  ])
  // R-11：startupMessage 死状态与 renderStartupScreen 已删除（从未渲染，消除启动期整树重渲染）
  const forceConfigFlagConsumedRef = useRef(false)
  // PRD-0044（S5 提前摘除）：模型下载完成"立即激活"确认弹窗链删除，模型激活归萤核AI引擎独占

  // AI服务状态管理（错误弹窗开合订阅已下沉 LazyMount 边界；回调经 getState 取稳定 action）
  const { initializeAIService } = useAIServiceInitialization()

  // 插件中心全局安装进度与环境可见性订阅上提至 App 顶层，支持 PluginCenterOverlay 走 LazyMount 懒加载且零事件遗漏
  useEffect(() => {
    const store = usePluginCenterStore.getState()
    const unsubProgress = store.subscribeProgress()
    const unsubVisibility = store.subscribeEnvironmentVisibility()
    return () => {
      unsubProgress()
      unsubVisibility()
    }
  }, [])

  // PRD-0044（S5）：模型迁移进度监听与迁移蒙版超时兜底随「内置模型迁移链」整体清退删除。
  // 依据：V4 已取消内置模型，模型下载/迁移完全归萤核AI引擎（engine 项目）自管；
  // 且主进程迁移服务在启动路径恒以 silent=true 运行，`llama/model-migration-progress`
  // 事件在真实运行中永不发送，渲染侧监听器与蒙版均为死链路。

  // PRD-0044（S5 提前摘除）：model-download-complete → 激活确认弹窗监听随激活链删除
  // （事件发送方已随 PRD-0042 llama 清退移除，监听器一并下线）

  const determineStartupPhase = useCallback(
    async (options?: { ignoreForceFlag?: boolean }) => {
      if (!window.electronAPI) {
        setLicenseStatusHydrated(true)
        setWorkspaceDirsHydrated(true)
        markPhaseDetermined()
        startupPhaseRef.current = 'config'
        setStartupPhase('config')
        return
      }

      // 独立窗口不初始化 AI 服务（/preview、/preview-window、/queue-window 均早退豁免）
      if (
        currentPath === '/preview' ||
        currentPath === '/preview-window' ||
        currentPath === '/queue-window'
      ) {
        markPhaseDetermined()
        startupPhaseRef.current = 'ready'
        setStartupPhase('ready')
        return
      }

      // 不再设置 determining 阶段，避免阻塞初始界面或显示主界面占位
      // setStartupPhase('determining')

      try {
        const [config, startupFlags] = await Promise.all([
          window.electronAPI!.getConfig(),
          typeof window.electronAPI!.getStartupFlags === 'function'
            ? window.electronAPI!.getStartupFlags()
            : Promise.resolve({ forceConfigStage: false, skipPluginGate: false })
        ])

        // 立即更新设置 Store，确保 UI 组件能获取到最新的配置值
        // 解决 WelcomeWizard 中获取默认值为空的问题
        useSettingsStore.getState().updateConfig(config)

        const shouldForceConfig =
          !options?.ignoreForceFlag &&
          !forceConfigFlagConsumedRef.current &&
          (startupFlags?.forceConfigStage ?? false)
        const skipPluginGate = Boolean(startupFlags?.skipPluginGate)
        setDevSkipPluginGate(skipPluginGate)

        if (shouldForceConfig) {
          forceConfigFlagConsumedRef.current = true
        }

        const languageConfirmed = config.languageConfirmed ?? false
        let hasDownloadedModel = false
        const aiServiceMode = config.aiServiceMode || 'local'

        logger.info(LogCategory.RENDERER, '=== 启动阶段判断开始 ===')
        logger.info(LogCategory.RENDERER, '当前 AI 模式:', aiServiceMode)
        logger.info(
          LogCategory.RENDERER,
          '语言已确认 (config.languageConfirmed):',
          languageConfirmed
        )

        // 本地模型下载/存在性由 Tier 2 引擎端负责（PRD-0042 零过渡 + PRD-0044 引擎单一真相）：
        // SELECTED_MODEL_ID 配置键已删除，桌面端启动判定不再做本地模型存在性检查，
        // 引擎是否就绪由 startup 探活与桥接熔断把关；此处本地模式视为可继续。
        if (aiServiceMode === 'local') {
          hasDownloadedModel = true
          logger.info(
            LogCategory.RENDERER,
            '本地模式：模型就绪态由萤核AI引擎独占，跳过桌面端模型检查:',
            {
              aiEngine: config.aiEngine || 'llama.cpp'
            }
          )
        } else if (aiServiceMode === 'cloud') {
          // 云端模式下，只要有选中的模型ID，就认为“已就绪”
          const cloudModelId = config.aiCloudSelectedModelId
          const hasCloudConfig = !!(config.aiCloudProvider && config.aiCloudApiKey && cloudModelId)
          hasDownloadedModel = hasCloudConfig
          logger.info(LogCategory.RENDERER, '检查云端配置状态:', {
            hasCloudConfig,
            cloudModelId
          })
        }

        // 核心逻辑：欢迎向导强校验门禁（语言确认 + 基础 AI 引擎插件装配 + 正式完成标记）
        // 严禁在语言已确认时自动抹平 IS_FIRST_RUN，未完成第二步插件装配绝不允许进入主界面
        // 语言未确认前主进程会延后 initializeFullServices（modular-resource:list 尚未注册），
        // 且跳过插件门禁 / 无插件中心版本（如 Alight）无需查询，避免冷启动产生无意义的 IPC 报错
        let installedModules: WelcomeGateModuleLike[] | null = null
        const needPluginGateQuery =
          Boolean(config.languageConfirmed) && !skipPluginGate && hasPluginCenter
        const modularBridge =
          (window.electronAPI as any)?.modularResource || (window as any).modularResource
        if (needPluginGateQuery && typeof modularBridge?.list === 'function') {
          try {
            const listRes = await modularBridge.list({ scope: 'installed' })
            if (Array.isArray(listRes)) {
              installedModules = listRes
            }
          } catch (err) {
            logger.warn(LogCategory.RENDERER, '查询已安装基础 AI 引擎失败:', err)
          }
        }

        const requireAlightOaGate = shouldRequireAlightOaPasscode({
          hasCloudAccount,
          region: getAppRegion(),
          language: config.defaultLanguage || i18nScope?.activeLanguage
        })

        const gateDecision = resolveWelcomeGateState({
          config,
          installedModules,
          ignoreFirstRunFlag: Boolean(options?.ignoreForceFlag),
          forceConfigStage: shouldForceConfig,
          skipPluginGate: skipPluginGate || !hasPluginCenter,
          requireAlightOaGate
        })

        if (!gateDecision.completed) {
          logger.info(
            LogCategory.RENDERER,
            `-> 欢迎向导强校验未通过 (${gateDecision.reason})，进入配置阶段 Step ${gateDecision.step}`
          )
          if (typeof window !== 'undefined') {
            localStorage.removeItem('languageConfirmed')
          }
          setWelcomeInitialStep(gateDecision.step)
          hasStartedProbeRef.current = false
          setProbeOutcome(null)
          startupPhaseRef.current = 'config'
          markPhaseDetermined()
          setStartupPhase('config')
          return
        }

        // 3. 授权检查（在欢迎向导完成后执行，避免离线授权弹窗取代或打断欢迎向导）
        const attemptAtCall = hydrationAttemptRef.current
        let licenseResult: Awaited<
          ReturnType<NonNullable<typeof window.electronAPI>['license']['getStatus']>
        >
        try {
          licenseResult = await window.electronAPI!.license.getStatus()
        } catch (licenseErr) {
          logger.error(
            LogCategory.RENDERER,
            '冷启动读取授权状态失败，切入水合失败兜底:',
            licenseErr
          )
          if (attemptAtCall === hydrationAttemptRef.current) {
            setLicenseStatusHydrated(false)
            applyHydrationFailure('error')
            markPhaseDetermined()
            startupPhaseRef.current = 'initializing'
            setStartupPhase('initializing')
          }
          return
        }
        if (attemptAtCall !== hydrationAttemptRef.current) {
          return
        }

        // 获取 tier 数据中的 can_offline 门控
        // 注意：tierStore.tier 默认值为 UserTier.FREE（真值），不能用 `!tierStore.tier` 判断是否已加载
        let canOffline = false
        if (licenseResult.status === 'AUTHORIZED') {
          try {
            const tierStore = useTierStore.getState()
            await tierStore.fetchProfile?.()
            const { computed_limits } = useTierStore.getState()
            canOffline = computed_limits?.can_offline === true
          } catch (e) {
            logger.warn(LogCategory.RENDERER, '获取 tier 数据失败', e)
          }
        }

        if (attemptAtCall !== hydrationAttemptRef.current) {
          return
        }
        setLicenseInfo({ ...licenseResult, canOffline })
        setLicenseStatusHydrated(true)

        if (
          licenseResult.status !== 'AUTHORIZED' &&
          licenseResult.status !== 'LOCAL_GRACE_PENDING'
        ) {
          logger.warn(
            LogCategory.RENDERER,
            '授权未通过，进入主界面后弹层提示:',
            licenseResult.status
          )
        }

        // 4. 检查模型是否就绪
        if (!hasDownloadedModel) {
          // 如果是从欢迎向导点击完成（ignoreForceFlag为true），即使检测还没就绪也允许继续
          // 这样可以避免因为状态同步延迟导致的重定向循环
          if (options?.ignoreForceFlag) {
            logger.info(
              LogCategory.RENDERER,
              '-> 检测到欢迎向导完成触发，虽然模型未就绪，但允许进入初始化阶段进行深度检查'
            )
            markPhaseDetermined()
            startupPhaseRef.current = 'initializing'
            setStartupPhase('initializing')
            return
          }

          // 不再强制用户必须下载模型才能进入主程序，
          // 允许进入主程序，让用户在设置页面处理，或者由后续的 AI 初始化逻辑尝试恢复
          logger.warn(
            LogCategory.RENDERER,
            '-> 模型尚未就绪（本地未下载或云端未配置），但允许继续进入初始化阶段'
          )
          markPhaseDetermined()
          startupPhaseRef.current = 'initializing'
          setStartupPhase('initializing')
          return
        }

        localStorage.setItem('languageConfirmed', 'true')
        logger.info(LogCategory.RENDERER, '-> 直接进入初始化阶段')
        markPhaseDetermined()
        startupPhaseRef.current = 'initializing'
        setStartupPhase('initializing')
      } catch (error) {
        logger.error(LogCategory.RENDERER, '判定启动阶段失败:', error)
        // 报错时默认进入配置阶段（最安全）
        markPhaseDetermined()
        startupPhaseRef.current = 'config'
        setStartupPhase('config')
      }
    },
    [applyHydrationFailure, forceConfigFlagConsumedRef, markPhaseDetermined]
  )

  useEffect(() => {
    const initTheme = async () => {
      try {
        if (window.electronAPI?.getConfig) {
          const config = await window.electronAPI.getConfig()
          await i18nScope.change(config.language)
          document.documentElement.lang = config.language
          applyLangFamilyAttribute(config.language)
          if (config.theme) {
            setTheme(config.theme)
          }
        }
      } catch (error) {
        logger.error(LogCategory.RENDERER, '初始化主题失败:', error)
      }
    }
    initTheme()
  }, [setTheme])

  // 启动期预加载插件清单：无条件从后端拉取真实 install_state，刷新前端 store 的种子兜底数据。
  // 根因：usePluginCenterStore.modules 初始值来自 getInitialPlugins()，其中 TTS 插件种子的
  // install_state 恒为 'not_installed'；若不在启动期主动 loadModules()，TTSActionGroup /
  // GlobalTTSPlaybackBar 等依赖 hasActiveTTS 判定的 UI 会长期误判为「未激活」而不显示，
  // 直到用户手动打开插件中心浮层才刷新。启动期无条件预加载一次即可彻底消除该空窗。
  useEffect(() => {
    void usePluginCenterStore.getState().loadModules()
  }, [])

  // PRD-0044（S5）：模型未下载强制跳转链（含迁移冷却竞态处理）随「内置模型下载链」整体清退删除。
  // 依据：V4 已取消内置模型，模型存在性与下载完全归萤核AI引擎自管；
  // 且主进程侧 `modelNotDownloadedListeners` 从未被遍历、`notifyModelNotDownloaded` 从未被调用，
  // `model-not-downloaded` 事件在真实运行中永不发送，本监听器及其强制跳转逻辑为死链路。

  // 监听系统通知 (来自主进程)
  useEffect(() => {
    if (window.electronAPI?.onSystemNotification) {
      const unsubscribe = window.electronAPI.onSystemNotification((data: any) => {
        const { type, message, sticky, id, autoClose, action } = data

        // 转换通知参数
        const duration = sticky ? 0 : autoClose || 3000

        // 处理 Action
        let toastAction: any = undefined
        if (action) {
          toastAction = {
            label: action.label,
            onClick: () => {
              // PRD-0044：'AI_MODEL' 分类已合并为 'AI_ENGINE_CONFIG'（与主进程通知 action 同步改名）
              if (action.category === 'AI_ENGINE_CONFIG') {
                useSettingsStore.getState().openSettings(SettingsCategory.AI_ENGINE_CONFIG)
              } else if (action.category === 'GENERAL') {
                useSettingsStore.getState().openSettings((SettingsCategory as any).GENERAL)
              } else {
                useSettingsStore.getState().openSettings()
              }
            }
          }
        }

        switch (type) {
          case 'success':
            toast.success(message, duration, id, toastAction)
            break
          case 'error':
            toast.error(message, duration, id, toastAction)
            break
          case 'warning':
            toast.warning(message, duration, id, toastAction)
            break
          case 'info':
          default:
            toast.info(message, duration, id, toastAction)
            break
        }
      })
      return () => {
        if (unsubscribe) unsubscribe()
      }
    }
    return undefined
  }, [])

  // AI Skill API — 整理方案应用：监听后端转发的整理方案数据，导航到整理页面
  useEffect(() => {
    if (typeof window.electronAPI?.onApplyOrganizePlan !== 'function') return
    const unsubscribe = window.electronAPI.onApplyOrganizePlan(payload => {
      navigate('/organize', { state: { pendingOrganizePlan: payload } })
    })
    return () => {
      unsubscribe?.()
    }
  }, [navigate])

  // 全局鼠标悬浮事件委托：在普通 truncate/line-clamp 文本实际发生溢出折断时，动态赋予原生 title 提示。
  // R-24：原生 for 遍历 classList（零数组分配）；溢出测量放单槽 rAF（移走即 cancel），
  // 避免高频 mouseover 同步读布局引发强制重排。
  useEffect(() => {
    let rafId = 0
    let pendingTarget: HTMLElement | null = null
    let pendingLineClamp = false

    const handleMouseOver = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      if (!target || !target.classList) return

      // 1. 原生 for 遍历匹配省略特性（仅检查 e.target 自身，不冒泡展开）
      let isEllipsisElement = target.hasAttribute('data-overflow-tip')
      let isLineClamp = false
      const classList = target.classList
      for (let i = 0; i < classList.length; i++) {
        const cls = classList[i]
        if (cls === 'truncate') {
          isEllipsisElement = true
        } else if (cls.startsWith('line-clamp-')) {
          isEllipsisElement = true
          isLineClamp = true
        }
      }
      if (!isEllipsisElement) return

      // 2. 单槽 rAF：同一帧内多次 mouseover 只保留最后一个目标，移走即撤销测量
      pendingTarget = target
      pendingLineClamp = isLineClamp
      if (rafId) cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        rafId = 0
        const el = pendingTarget
        const lineClamp = pendingLineClamp
        pendingTarget = null
        if (!el || !el.isConnected) return

        const isOverflowing = lineClamp
          ? el.scrollHeight > el.clientHeight
          : el.scrollWidth > el.clientWidth

        // 3. 动态赋予/移出 title 属性
        const currentText = el.textContent?.trim() || ''
        if (isOverflowing) {
          if (el.getAttribute('title') !== currentText) {
            el.setAttribute('title', currentText)
          }
        } else if (el.hasAttribute('title')) {
          el.removeAttribute('title')
        }
      })
    }

    document.addEventListener('mouseover', handleMouseOver, { passive: true })
    return () => {
      document.removeEventListener('mouseover', handleMouseOver)
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [])

  /**
   * 拉取并对齐 AI 服务状态（启动兜底 / 可见性重同步用，非周期轮询）。
   * 返回 true 表示已到达真实终态（就绪 / 推理中 / 真实异常 / 真实停止），可停退避表。
   */
  const checkAIStatus = useCallback(async (): Promise<boolean> => {
    try {
      if (window.electronAPI) {
        const aiStatus: any = await window.electronAPI.getAIStatus()
        // 防状态覆盖：模型热切换期间的瞬态 STOPPED 不得覆盖加载态
        //（与 model-store push 监听器同一守卫口径）
        if (isModelSwitchingActive() && aiStatus?.status === AIServiceStatus.STOPPED) {
          return false
        }
        const isRunning = aiStatus?.status === AIServiceStatus.PROCESSING
        useAIModelStore.getState().setModelStatus(isRunning ? 'loaded' : 'idle', isRunning)

        // 关键修复：同时更新 useModelStore，Footer 是从 useModelStore 读取服务状态的
        if (aiStatus?.status) {
          useModelStore.getState().setServiceStatus(aiStatus.status)
          useModelStore.getState().setModelMode(aiStatus.modelMode || null)
          useModelStore.getState().setModelName(aiStatus.modelName || null)
          useModelStore.getState().setProvider(aiStatus.provider || null)
          // 关键修复：将 AI 状态的模型显存需求与体积写回 ModelStore，
          // 否则切换模型后 Footer 的"高性能显卡"推荐提示会沿用旧模型信息，
          // 只有收到 ai-model-status-changed 事件才会更新，轮询无法纠正
          useModelStore.getState().setVramRequiredGB(aiStatus.vramRequiredGB)
          useModelStore.getState().setTotalSizeBytes(aiStatus.totalSizeBytes)
        }
        return isSettledAIStatus(aiStatus?.status)
      }
    } catch (error) {
      logger.error(LogCategory.RENDERER, '检查AI状态失败:', error)
    }
    return false
  }, [])

  const initAppRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const initAppRetryCountRef = useRef(0)
  const initAppInFlightRef = useRef(false)
  const initAppFirstErrorRef = useRef<string | null>(null)
  const initializeApplicationRef = useRef<() => Promise<void>>(async () => {})

  const initializeApplication = useCallback(async () => {
    if (initAppInFlightRef.current) return
    if (initAppRetryTimerRef.current) {
      clearTimeout(initAppRetryTimerRef.current)
      initAppRetryTimerRef.current = null
    }
    initAppInFlightRef.current = true
    try {
      if (window.electronAPI?.initializeAppPhase) {
        await window.electronAPI.initializeAppPhase()
      }

      // 使用AI服务Store进行初始化（ST-P0-4：启动期传入 startupPhaseAOnly，由主进程 Deferred 链后台完成重型加载）
      try {
        await initializeAIService({ startupPhaseAOnly: true })
        logger.info(LogCategory.RENDERER, 'AI服务阶段 A 初始化成功')
      } catch (error) {
        logger.warn(LogCategory.RENDERER, 'AI服务初始化失败，将在后续使用时重试:', error)
      }

      await checkAIStatus()
      initAppRetryCountRef.current = 0
      initAppFirstErrorRef.current = null
      // 关键修复：只有当前阶段仍是 initializing 时才设为 ready，
      // 防止 determineStartupPhase 已将阶段改为 licensing 后被覆盖
      setStartupPhase(prev => (prev === 'initializing' ? 'ready' : prev))
    } catch (error) {
      logger.error(LogCategory.RENDERER, '应用初始化失败:', error)
      let errMessage = 'Unknown error'
      try {
        errMessage = error instanceof Error ? error.stack || error.message : String(error)
      } catch {
        errMessage = '[unserializable error]'
      }
      const currentRetryCount = initAppRetryCountRef.current
      if (currentRetryCount === 0) {
        initAppFirstErrorRef.current = errMessage
      }
      try {
        const payload = JSON.stringify({
          timestamp: new Date().toISOString(),
          stage: 'initializeApplication',
          startupPhase: startupPhaseRef.current,
          retryCount: currentRetryCount,
          ...(currentRetryCount > 0 && initAppFirstErrorRef.current
            ? { firstError: initAppFirstErrorRef.current }
            : {}),
          error: errMessage
        })
        void window.electronAPI
          ?.writeDiagnosticLog?.('renderer-startup-error.log', payload)
          ?.catch(logErr => {
            logger.warn(LogCategory.RENDERER, '写入 renderer-startup-error.log 失败:', logErr)
          })
      } catch (logErr) {
        logger.warn(LogCategory.RENDERER, '序列化 renderer-startup-error.log 失败:', logErr)
      }
      // 若仍停留在 initializing 阶段且未超过单次有界重试上限，延时自愈重试一次，避免永久滞留漏发 renderer:phase:ready
      if (
        isAppMountedRef.current &&
        startupPhaseRef.current === 'initializing' &&
        initAppRetryCountRef.current < 1
      ) {
        initAppRetryCountRef.current += 1
        if (initAppRetryTimerRef.current) {
          clearTimeout(initAppRetryTimerRef.current)
        }
        initAppRetryTimerRef.current = setTimeout(() => {
          initAppRetryTimerRef.current = null
          if (isAppMountedRef.current && startupPhaseRef.current === 'initializing') {
            void initializeApplicationRef.current()
          }
        }, 500)
      }
      // 如果初始化过程中发现授权丢失，由 determineStartupPhase 或 onUnauthorized 监听器处理
      // 此处不再强制设为 ready，而是保留当前状态
    } finally {
      initAppInFlightRef.current = false
    }
  }, [checkAIStatus])

  initializeApplicationRef.current = initializeApplication

  useEffect(() => {
    return () => {
      if (initAppRetryTimerRef.current) {
        clearTimeout(initAppRetryTimerRef.current)
        initAppRetryTimerRef.current = null
      }
    }
  }, [])

  // 监听授权失效通知 (Security Enforcement)
  useEffect(() => {
    if (window.electronAPI?.license?.onUnauthorized) {
      const unsubscribe = window.electronAPI.license.onUnauthorized(result => {
        if (result?.status === 'LOCAL_GRACE_PENDING') {
          return
        }
        // 欢迎向导强校验期间或启动阶段尚未完成判定时，严禁通过 reload 或弹窗打断欢迎向导；
        // 仅记录最新授权状态，待欢迎向导完成后再触发授权拦截。
        if (startupPhaseRef.current === 'config' || !hasDeterminedPhaseRef.current) {
          logger.info(
            LogCategory.RENDERER,
            '欢迎向导尚未完成，延后处理授权失效通知:',
            result.status
          )
          setLicenseInfo(result)
          return
        }
        // 探索态、冷启水合期及水合失败期豁免强制刷新，避免探索期死循环刷新（Spec v1.8 §2.2）
        if (
          isGuestPreviewAllowedRef.current ||
          !startupGateHydratedRef.current ||
          hydrationFailedRef.current
        ) {
          setLicenseInfo(result)
          return
        }
        logger.warn(LogCategory.RENDERER, '收到授权失效通知，切入授权强锁页:', result.status)
        setLicenseInfo(result)
        dispatchAuthGate({ type: 'LICENSE_HARD_BLOCK', view: 'offline' })
      })
      return () => {
        if (unsubscribe) unsubscribe()
      }
    }
    return undefined
  }, [dispatchAuthGate])

  // 渲染端首帧时间点上报（W0-02）
  useEffect(() => {
    return reportRendererStartupMarkAfterPaint('renderer:first-paint')
  }, [])

  useEffect(() => {
    determineStartupPhase()
  }, [determineStartupPhase])

  const prevInitPhaseRef = useRef<StartupPhase | null>(null)
  useEffect(() => {
    // 门禁判定未完成前禁止抢跑 initializeApplication，避免本地残留 localStorage.languageConfirmed='true'
    // 时在主进程延后 initializeFullServices 期间提前触发 AI 服务初始化报错
    if (!hasDeterminedPhase) {
      return
    }
    const enteredInitializing =
      startupPhase === 'initializing' && prevInitPhaseRef.current !== 'initializing'
    prevInitPhaseRef.current = startupPhase
    if (enteredInitializing) {
      initAppRetryCountRef.current = 0
      initAppFirstErrorRef.current = null
    }
    if (startupPhase === 'initializing') {
      void initializeApplication()
    } else if (initAppRetryTimerRef.current) {
      clearTimeout(initAppRetryTimerRef.current)
      initAppRetryTimerRef.current = null
    }
  }, [hasDeterminedPhase, initializeApplication, startupPhase])

  // TM-W2 / J-02：废除原 15s 常驻轮询。模型 / 服务状态由 ai-model-status-changed
  // push 权威驱动（model-store / ai-service-store 模块级监听）；此处仅保留
  // 「启动未就绪窗口」的受控退避兜底，到达真实终态后立即停表（空闲 0 定时器唤醒）；
  // 切回可见时一次性重同步（引擎裸探活 recordFailure:false，EQ-6 防误开熔断）。
  useEffect(() => {
    if (startupPhase !== 'ready') return
    // 独立队列窗豁免主窗口状态兜底轮询与可见性重同步
    if (currentPath === '/queue-window') return

    reportRendererStartupMark('renderer:phase:ready')

    const pushAvailable = typeof window.electronAPI?.onModelStatusChanged === 'function'
    const fallback = createPushFirstFallback({
      pull: checkAIStatus,
      pushAvailable
    })
    fallback.start()

    // TODO-02 收口：终态就绪判定改为订阅 model-store 已落地的状态字段，
    // 严禁在此再注册一份 onModelStatusChanged IPC 监听（model-store / ai-service-store
    // 已在模块级权威监听同一 push，App 侧重复注册会双写同一次广播、放大主线程回调）。
    const settleIfSettled = (status: string | null | undefined) => {
      if (isSettledAIStatus(status)) fallback.notifyReady()
    }
    settleIfSettled(useModelStore.getState().serviceStatus)
    const unsubscribe = useModelStore.subscribe((state, prev) => {
      if (state.serviceStatus === prev.serviceStatus) return
      settleIfSettled(state.serviceStatus)
    })

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void checkAIStatus()
      // 极端断连窗口重同步：裸探活不计入熔断（EQ-6）；萤核千寻不连接生成式引擎
      if (hasGenerativeLlm) {
        void useEngineStore.getState().load({ recordFailure: false })
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      fallback.dispose()
      unsubscribe()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [startupPhase, checkAIStatus])

  // 进入主流程即注册后台会员/萤火变更通知监听（仅豁免独立队列窗与首次启动 config 欢迎向导阶段）：
  // 不能等到 startupPhase === 'ready' 才注册，否则 initializing 阶段主进程完成授权确认与
  // syncLocalCacheAndNotify 广播的 userTier/profileChanged 会被漏接，导致头像停留在免费版直到手动点击菜单；
  // 同时豁免 config 阶段，避免欢迎向导期间触发 onDeviceUnbound 弹窗/Toast 干扰；
  // 先注册监听再主动拉取一次 profile，消除「主进程先广播、渲染进程后监听」的启动竞态窗口。
  const isQueueWindow = currentPath === '/queue-window'
  const isConfigPhase = startupPhase === 'config'
  useEffect(() => {
    if (isQueueWindow || isConfigPhase) return
    const tierStore = useTierStore.getState()
    const cleanup = tierStore.registerProfileListener?.()
    if (gateFlags.startupGateHydrated && !gateFlags.isGuestPreviewAllowed) {
      void tierStore.fetchProfile?.()
    }
    return () => {
      if (typeof cleanup === 'function') {
        cleanup()
      }
    }
  }, [isQueueWindow, isConfigPhase, gateFlags.startupGateHydrated, gateFlags.isGuestPreviewAllowed])

  // 主界面就绪后空闲预取高频设置弹窗与插件中心壳（独立队列窗与独立预览窗豁免）
  useEffect(() => {
    if (
      startupPhase !== 'ready' ||
      currentPath === '/queue-window' ||
      currentPath === '/preview-window' ||
      currentPath === '/preview'
    ) {
      return
    }
    const prefetchHeavyOverlays = () => {
      prefetchWorkspaceSettingsDialog()
      prefetchSystemSettingsDialog()
      prefetchPluginCenterOverlay()
    }
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(prefetchHeavyOverlays, {
        timeout: 3000
      })
      return () => {
        win.cancelIdleCallback?.(idleId)
      }
    }
    const timer = window.setTimeout(prefetchHeavyOverlays, 1500)
    return () => window.clearTimeout(timer)
  }, [startupPhase, currentPath])

  // 监听手动触发的授权检查失败事件 (用于弹窗交互中的验证)
  useEffect(() => {
    const handleManualUnauthorized = (event: any) => {
      const result = event.detail
      if (result?.status === 'LOCAL_GRACE_PENDING') {
        return
      }
      if (startupPhaseRef.current === 'config' || !hasDeterminedPhaseRef.current) {
        logger.info(
          LogCategory.RENDERER,
          '欢迎向导尚未完成，延后处理手动触发的授权失效事件:',
          result?.status
        )
        setLicenseInfo(result)
        return
      }
      if (
        isGuestPreviewAllowedRef.current ||
        !startupGateHydratedRef.current ||
        hydrationFailedRef.current
      ) {
        setLicenseInfo(result)
        return
      }
      logger.warn(LogCategory.RENDERER, '收到手动触发的授权失效事件:', result.status)
      if (isAuthorizedFormalStateRef.current && startupPhase !== 'licensing') {
        window.location.reload()
        return
      }
      setLicenseInfo(result)
      dispatchAuthGate({ type: 'LICENSE_HARD_BLOCK', view: 'offline' })
    }

    window.addEventListener('app:unauthorized', handleManualUnauthorized as EventListener)
    return () =>
      window.removeEventListener('app:unauthorized', handleManualUnauthorized as EventListener)
  }, [dispatchAuthGate, startupPhase])

  // 冷启水合失败单飞重试（递增请求代次，彻底丢弃旧代次迟到响应）
  const handleRetryHydration = useCallback(async () => {
    if (isRetryingHydrationRef.current) return
    isRetryingHydrationRef.current = true
    setIsRetryingHydration(true)
    const nextAttempt = hydrationAttemptRef.current + 1
    hydrationAttemptRef.current = nextAttempt
    setHydrationAttempt(nextAttempt)
    resetHydrationFailure()
    setWorkspaceDirsHydrated(false)
    setLicenseStatusHydrated(false)
    dispatchAuthGate({ type: 'HYDRATION_RETRY' })
    try {
      const [, dirsOk] = await Promise.all([
        refreshAppRegionState(),
        loadDirectoriesRef.current(nextAttempt),
        determineStartupPhase({ ignoreForceFlag: true })
      ])
      if (!dirsOk && hydrationAttemptRef.current === nextAttempt && isAppMountedRef.current) {
        applyHydrationFailure('error')
      }
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[App] 重新水合启动状态失败:', err)
      if (hydrationAttemptRef.current === nextAttempt && isAppMountedRef.current) {
        applyHydrationFailure('error')
      }
    } finally {
      isRetryingHydrationRef.current = false
      if (isAppMountedRef.current) {
        setIsRetryingHydration(false)
      }
    }
  }, [applyHydrationFailure, determineStartupPhase, dispatchAuthGate, resetHydrationFailure])

  // R-11：renderStartupScreen 死代码已删除（无任何调用点，startupMessage 从未上屏）

  // 移除 initializing 阶段的阻塞遮罩，允许直接进入应用
  // 并移除 licensing 阶段的阻塞全屏，改为进入主界面后弹层提示

  // R-11：/queue-window 独立渲染早退——彻底跳过主壳浮层/弹窗挂载与启动初始化，
  // 语言/主题由 renderer.tsx 顶层 config-sync 保持同步；队列页代码独立异步 chunk。
  if (currentPath === '/queue-window') {
    return (
      <ErrorBoundary>
        <Suspense fallback={null}>
          <QueueWindowPageLazy />
        </Suspense>
        <ToastContainer />
        <DatabaseQuarantineDialog />
      </ErrorBoundary>
    )
  }

  // 仅在 config 阶段显示欢迎向导进行语言选择与基础能力装配
  if (startupPhase === 'config') {
    return (
      <ErrorBoundary>
        <div className="h-screen w-screen relative">
          <WelcomeWizard
            initialStep={welcomeInitialStep}
            skipPluginGate={devSkipPluginGate || !hasPluginCenter}
            onComplete={() => {
              localStorage.setItem('languageConfirmed', 'true')
              // 重置探针状态，确保离开欢迎向导后总是基于当前网络执行一次新鲜 region:probe 分流
              hasStartedProbeRef.current = false
              setProbeOutcome(null)
              // 立即进入初始化阶段，隐藏欢迎向导；后台异步执行授权/模型检查，并刷新插件状态以即时呈现后台安装进度
              void usePluginCenterStore.getState().loadModules()
              markPhaseDetermined()
              startupPhaseRef.current = 'initializing'
              setStartupPhase('initializing')
              determineStartupPhase({ ignoreForceFlag: true })
            }}
          />
        </div>
        <ToastContainer />
        <DatabaseQuarantineDialog />
      </ErrorBoundary>
    )
  }

  const showHydrationMask =
    !gateFlags.startupGateHydrated &&
    !hydrationFailed &&
    currentPath !== '/preview-window' &&
    currentPath !== '/queue-window'

  return (
    <ErrorBoundary>
      <div className="app h-screen flex flex-col overflow-hidden">
        {hasCloudAccount && <CrossRegionNoticeBanner />}
        {showHydrationMask && (
          <div
            data-testid="startup-gate-hydration-mask"
            className="fixed inset-0 z-[10060] flex items-center justify-center bg-background/85 backdrop-blur-xs"
          >
            <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-card px-6 py-5 shadow-lg">
              <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
              <p className="text-sm font-medium text-foreground">
                {t('正在准备应用环境，请稍候...')}
              </p>
            </div>
          </div>
        )}
        {hydrationFailed && (
          <div
            data-testid="startup-gate-hydration-failed-panel"
            className="fixed inset-0 z-[10065] flex items-center justify-center bg-background/95 backdrop-blur-sm p-4"
          >
            <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 shadow-2xl space-y-4 text-center">
              <h2 className="text-lg font-bold text-foreground">
                {hydrationFailedReason === 'timeout' ? t('应用准备耗时较长') : t('应用初始化失败')}
              </h2>
              <p className="text-sm text-muted-foreground">
                {hydrationFailedReason === 'timeout'
                  ? t('后台仍在准备应用环境，请稍候（就绪后将自动进入），或点击下方按钮重新加载。')
                  : t('未能读取启动状态，请点击下方按钮重新加载。')}
              </p>
              <button
                type="button"
                data-testid="startup-gate-hydration-retry-btn"
                disabled={isRetryingHydration}
                onClick={() => void handleRetryHydration()}
                className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-60 cursor-pointer"
              >
                {isRetryingHydration ? t('正在重新加载...') : t('重新加载')}
              </button>
            </div>
          </div>
        )}
        {!hydrationFailed && derivedGateProps.showDegradedPanel && (
          <div
            data-testid="region-degraded-panel"
            className="fixed inset-0 z-[10055] flex items-center justify-center bg-background/95 backdrop-blur-sm p-4"
          >
            <div className="w-full max-w-md rounded-2xl border border-amber-500/30 bg-card p-6 shadow-2xl space-y-4 text-center">
              <h2 className="text-lg font-bold text-foreground">{t('本地服务暂时未能完成启动')}</h2>
              <p className="text-sm text-muted-foreground">
                {t('部分基础服务启动受阻，您可以点击重试以恢复完整功能，或切换账号重新验证。')}
              </p>
              <div className="flex flex-col gap-2.5 pt-1">
                <button
                  type="button"
                  data-testid="region-degraded-retry-btn"
                  disabled={isRetryingStartup}
                  onClick={() => void handleRetryDeferredStartup()}
                  className="w-full rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-60 cursor-pointer"
                >
                  {isRetryingStartup ? t('正在重试...') : t('重试')}
                </button>
                <div className="flex items-center justify-center gap-3 pt-1">
                  <button
                    type="button"
                    data-testid="region-degraded-relogin-btn"
                    disabled={isRetryingStartup}
                    onClick={() => {
                      degradedEscapeActiveRef.current = true
                      dispatchAuthGate({
                        type: 'PREEMPT_MANDATORY',
                        reason: 'has_ever_logged_in',
                        view: 'online',
                        forceReplaceReason: true
                      })
                    }}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer disabled:opacity-50"
                  >
                    {t('重新登录')}
                  </button>
                  <span className="text-border">|</span>
                  <button
                    type="button"
                    data-testid="region-degraded-offline-btn"
                    disabled={isRetryingStartup}
                    onClick={() => {
                      degradedEscapeActiveRef.current = true
                      dispatchAuthGate({
                        type: 'PREEMPT_MANDATORY',
                        reason: 'license_hard_block',
                        view: 'offline',
                        forceReplaceReason: true
                      })
                    }}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer disabled:opacity-50"
                  >
                    {t('离线激活')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
        {hasLicense && !hydrationFailed && derivedGateProps.showLicenseGateway && (
          <LicenseGateway
            status={(licenseInfo?.status as any) || 'UNAUTHORIZED'}
            error={licenseInfo?.error}
            canOffline={licenseInfo?.canOffline}
            allowClose={derivedGateProps.allowClose}
            skipSuccessDelay={derivedGateProps.skipSuccessDelay}
            suggestedRegion={probeOutcome?.suggestedRegion}
            onClose={() => dispatchAuthGate({ type: 'CANCEL' })}
            onPhaseChange={phase => dispatchAuthGate({ type: 'SET_PHASE', phase })}
            onSwitchToOnlineLogin={() => {
              dispatchAuthGate({ type: 'SWITCH_VIEW', view: 'online' })
            }}
            onActivated={async activatedInfo => {
              logger.info(LogCategory.RENDERER, '授权成功，正在刷新授权状态与登录态校验...')
              let refreshed: any = null
              try {
                refreshed = await window.electronAPI?.license?.getStatus?.()
                if (refreshed) {
                  setLicenseInfo(refreshed)
                } else if (activatedInfo?.status) {
                  setLicenseInfo(prev => ({
                    ...(prev || {}),
                    status: activatedInfo.status!,
                    ...(activatedInfo.source ? { source: activatedInfo.source } : {})
                  }))
                }
              } catch (err) {
                logger.warn(LogCategory.RENDERER, '[App] 授权激活后刷新状态失败:', err)
              }

              const effectiveSource = refreshed?.source ?? activatedInfo?.source
              const effectiveStatus = refreshed?.status ?? activatedInfo?.status

              // 企业离线授权文件显式放行免登录直入主界面
              if (effectiveSource === 'offline_file' && effectiveStatus === 'AUTHORIZED') {
                const current = authSessionRef.current
                const intent =
                  current.mode === 'optional'
                    ? current.intent
                    : current.mode === 'mandatory'
                      ? current.pendingIntent
                      : undefined
                setSessionLoggedOutOrUnbound(false)
                void refreshAppRegionState()
                dispatchAuthGate({ type: 'AUTH_COMPLETED' })
                consumeAuthContinuationIntent(intent)
                return 'entered'
              }

              // 个人「我已打开网络」分支：必须在关闭离线门禁前校验是否已登录，
              // 未登录过一律不得进入主界面，直接切换回在线登录弹窗
              const requiresLogin = await evaluateRequiresDeviceLogin(effectiveSource)
              if (requiresLogin) {
                setProbeOutcome(prev =>
                  prev?.online
                    ? prev
                    : { online: true, suggestedRegion: prev?.suggestedRegion, timedOut: false }
                )
                dispatchAuthGate({ type: 'SET_PHASE', phase: 'editing' })
                dispatchAuthGate({ type: 'SWITCH_VIEW', view: 'online' })
                return 'require_login'
              }

              const current = authSessionRef.current
              const intent =
                current.mode === 'optional'
                  ? current.intent
                  : current.mode === 'mandatory'
                    ? current.pendingIntent
                    : undefined
              setSessionLoggedOutOrUnbound(false)
              void refreshAppRegionState()
              dispatchAuthGate({ type: 'AUTH_COMPLETED' })
              consumeAuthContinuationIntent(intent)
              return 'entered'
            }}
          />
        )}
        <AIClassificationHandler />
        <div className="flex-1 flex flex-col overflow-hidden relative">
          {/* 整理视图 - KeepAlive（R-23 可见性上下文 + memo 隔离） */}
          {hasMountedOrganize && (
            <KeepAlivePane visible={currentPath === '/organize'}>
              <MemoOrganize />
            </KeepAlivePane>
          )}

          {/* 真实目录视图 - KeepAlive */}
          {hasMountedReal && (
            <KeepAlivePane visible={currentPath === '/' || currentPath === '/real-directory'}>
              <MemoRealDirectory />
            </KeepAlivePane>
          )}

          {/* 已分析视图 - KeepAlive */}
          {hasMountedAnalyzed && (
            <KeepAlivePane visible={currentPath === '/analyzed-directory'}>
              <MemoAnalyzedDirectory />
            </KeepAlivePane>
          )}

          {/* 虚拟目录视图 - KeepAlive */}
          {hasVirtualDirectory && hasMountedVirtual && (
            <KeepAlivePane visible={currentPath.startsWith('/virtual-directory')}>
              <MemoVirtualDirectory />
            </KeepAlivePane>
          )}

          {/* 全域搜索浮层 - GlobalSearchOverlay (单例挂载于 App 顶层，R-05 既定排除项保持静态引入) */}
          <GlobalSearchOverlay workspaceDirectory={currentWorkspaceDirectory} />

          {/* 插件中心全局覆盖层 - PluginCenterOverlay (R-05 LazyMount，全局订阅已上提至 App 顶层) */}
          {hasPluginCenter && (
            <LazyMount
              useOpen={usePluginCenterOpen}
              load={loadPluginCenterOverlay}
              fallback={PLUGIN_CENTER_LOADING_FALLBACK}
            />
          )}

          {/* 基础路由占位，确保路由系统正常工作 */}
          <Routes>
            <Route path="/" element={null} />
            <Route path="/real-directory" element={null} />
            <Route path="/analyzed-directory" element={null} />
            <Route path="/organize" element={null} />
            <Route path="/virtual-directory" element={null} />
            <Route path="/virtual-directory/export" element={null} />
            <Route path="/preview-window" element={null} />
            {/* /queue-window 由上方独立早退分支渲染（R-11），不参与主壳路由 */}
          </Routes>
        </div>
        <QueueSplitPanel />
        <Footer />
        {/* R-05：低频非门禁弹窗 LazyMount 懒挂载（开合订阅内聚边界，首屏零挂载零加载） */}
        <LazyMount useOpen={useQueueModalOpen} load={loadAnalysisQueueModal} />
        <LazyMount useOpen={useReconciliationOpen} load={loadExtensionReconciliationDialog} />
        <LazyMount useOpen={useConfirmModalOpen} load={loadAnalysisConfirmModal} />
        <ToastContainer />
        <LazyMount
          useOpen={useSystemSettingsOpen}
          load={loadSystemSettingsDialog}
          fallback={SYSTEM_SETTINGS_LOADING_FALLBACK}
        />
        <LazyMount
          useOpen={useWorkspaceSettingsOpen}
          load={loadWorkspaceSettingsDialog}
          fallback={WORKSPACE_SETTINGS_LOADING_FALLBACK}
        />
        <LazyMount
          useOpen={useRulesOpen}
          load={loadFirecoresRulesDialog}
          injectOpen
          componentProps={{
            onOpenChange: open =>
              open
                ? useTierStore.getState().openRulesDialog()
                : useTierStore.getState().closeRulesDialog(),
            defaultTab: rulesDefaultTab
          }}
        />
        <LazyMount
          useOpen={useUpgradeOpen}
          load={loadUpgradeAccountDialog}
          injectOpen
          componentProps={{
            onOpenChange: open =>
              open
                ? useTierStore.getState().openUpgradeDialog()
                : useTierStore.getState().closeUpgradeDialog()
          }}
        />
        <UpdateNotification />
        <DatabaseQuarantineDialog />
        <DeviceBindModal
          open={hasCloudAccount && !hydrationFailed && derivedGateProps.showDeviceBindModal}
          onOpenChange={handleDeviceBindOpenChange}
          allowClose={derivedGateProps.allowClose}
          showOfflineSwitch={derivedGateProps.showOfflineSwitch}
          skipSuccessDelay={derivedGateProps.skipSuccessDelay}
          onPhaseChange={phase => dispatchAuthGate({ type: 'SET_PHASE', phase })}
          onLoginSuccess={handleOnlineLoginSuccess}
          suggestedRegion={probeOutcome?.suggestedRegion}
          onSwitchToOfflineLicense={() => {
            dispatchAuthGate({ type: 'SWITCH_VIEW', view: 'offline' })
          }}
        />

        {/* AI服务错误对话框（R-05 LazyMount；回调经 getState 取稳定 action） */}
        <LazyMount
          useOpen={useAIErrorDialogOpen}
          load={loadAIServiceErrorDialog}
          injectOpen
          componentProps={{
            onClose: () => useAIServiceStore.getState().closeErrorDialog(),
            onOpenSettings: () => {
              // PRD-0044：错误弹窗跳链改指「高级AI引擎配置」
              useSettingsStore.getState().openSettings(SettingsCategory.AI_ENGINE_CONFIG)
              useAIServiceStore.getState().closeErrorDialog()
            },
            onSwitchToCloud: () => {
              // PRD-0044：错误弹窗跳链改指「高级AI引擎配置」
              useSettingsStore.getState().openSettings(SettingsCategory.AI_ENGINE_CONFIG)
              useSettingsStore
                .getState()
                .updateConfigValue('AI_SERVICE_MODE', 'cloud', { preventAutoReload: true })
              useAIServiceStore.getState().closeErrorDialog()
            }
          }}
        />

        {/* PRD-0044（S5 提前摘除）：模型激活确认对话框随激活链删除 */}

        {/* PRD-0044（S5）：模型迁移蒙版随「内置模型迁移链」清退删除（见文件上方说明） */}
      </div>
      <PreviewOverlay />
    </ErrorBoundary>
  )
}

export default App
