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
import { PluginCenterOverlay } from './components/plugin-center/PluginCenterOverlay'
import { usePluginCenterStore } from './stores/plugin-center-store'
import { WelcomeWizard } from './components/welcome/WelcomeWizard'
import { resolveWelcomeGateState, type WelcomeGateModuleLike } from './lib/welcome-gate'
// PRD-0044（S5）：InitialSetupOverlay / GpuDriverOverlay / ModelDownloadProgress / use-model-download
// 等模型下载与本地切换残留 UI 已随「模型激活归萤核AI引擎独占」整体清退
import { LicenseGateway } from './components/license/LicenseGateway'
import { i18nScope, t } from '@app/languages'
import { applyLangFamilyAttribute } from './lib/lang-family'
import { useAppRegion } from './lib/app-region'
import {
  probeRegionWithTimeout,
  resolveGateRoutingDecision,
  shouldRequireDeviceLogin,
  shouldTriggerStartupProbe,
  RENDERER_PROBE_TIMEOUT_MS,
  type RendererProbeOutcome
} from './lib/region-startup-gate'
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
const loadSystemSettingsDialog = () =>
  import('./components/settings/SystemSettingsDialog').then(m => ({
    default: m.SystemSettingsDialog
  }))
const useSystemSettingsOpen = () => useSettingsStore(s => s.isSystemSettingsOpen)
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
  // Initialize invitation system
  useInvitation()

  // R-20/R-05：整店订阅改精确 selector；isRulesOpen/isUpgradeOpen 等开合订阅
  // 已下沉 LazyMount 边界自订阅，根组件仅保留低频 prop 与豁免项（DeviceBindModal）所需字段
  const rulesDefaultTab = useTierStore(s => s.rulesDefaultTab)
  const isDeviceBindOpen = useTierStore(s => s.isDeviceBindOpen)
  const setIsDeviceBindOpen = useTierStore(s => s.setIsDeviceBindOpen)
  const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)

  const location = useLocation()
  const currentPath = location.pathname
  const navigate = useNavigate()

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

  const regionState = useAppRegion()
  const [probeOutcome, setProbeOutcome] = useState<RendererProbeOutcome | null>(null)
  const [userForcedOfflineGateway, setUserForcedOfflineGateway] = useState(false)
  const [userForcedOnlineLogin, setUserForcedOnlineLogin] = useState(false)
  const [isRetryingStartup, setIsRetryingStartup] = useState(false)
  const [isLoginForPurchase, setIsLoginForPurchase] = useState(false)
  const loginOpenedForPurchaseRef = useRef(false)
  const hasStartedProbeRef = useRef(false)
  const isAppMountedRef = useRef(true)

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

  // 首次启动时检测当前设备是否已绑定账号（离线授权文件显式放行免登录直入主界面）
  useEffect(() => {
    let isMounted = true
    if (licenseInfo?.source === 'offline_file') {
      return
    }
    if (licenseInfo?.status !== 'AUTHORIZED') {
      return
    }
    const checkBind = async () => {
      if (!window.electronAPI?.deviceBind?.getStatus) {
        return
      }
      const requiresLogin = await evaluateRequiresDeviceLogin(licenseInfo?.source)
      if (isMounted && requiresLogin) {
        setIsDeviceBindOpen(true)
      }
    }
    void checkBind()

    const handleDeviceUnbound = () => {
      if (isMounted) {
        setIsDeviceBindOpen(true)
      }
    }
    window.addEventListener('firefly:device-unbound', handleDeviceUnbound)

    return () => {
      isMounted = false
      window.removeEventListener('firefly:device-unbound', handleDeviceUnbound)
    }
  }, [evaluateRequiresDeviceLogin, licenseInfo?.source, licenseInfo?.status, setIsDeviceBindOpen])

  // 离线授权后置交易登录唤起与 purchase:resume 自动续跳
  useEffect(() => {
    const handleOpenRegionLogin = (event: Event) => {
      const detail = (event as CustomEvent<{ forPurchase?: boolean }>).detail
      const forPurchase = Boolean(detail?.forPurchase)
      loginOpenedForPurchaseRef.current = forPurchase
      setIsLoginForPurchase(forPurchase)
      setUserForcedOfflineGateway(false)
      setUserForcedOnlineLogin(true)
      setIsDeviceBindOpen(true)
    }
    window.addEventListener('firefly:open-region-login', handleOpenRegionLogin)
    const unsubscribeResume = window.electronAPI?.purchase?.onResume?.(intent => {
      if (!intent?.action) return
      loginOpenedForPurchaseRef.current = false
      setIsLoginForPurchase(false)
      void openMarketingPricingUrl(intent.action as any, { skipPurchaseGuard: true })
    })
    return () => {
      window.removeEventListener('firefly:open-region-login', handleOpenRegionLogin)
      unsubscribeResume?.()
    }
  }, [setIsDeviceBindOpen])

  const handleRetryDeferredStartup = useCallback(async () => {
    if (isRetryingStartup || !window.electronAPI?.region?.retryDeferredStartup) return
    setIsRetryingStartup(true)
    try {
      const res = await window.electronAPI.region.retryDeferredStartup()
      if (res && res.ok === false) {
        toast.error(t('重试启动失败，请稍后再试'))
      }
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[App] 重试后台服务启动失败:', err)
      toast.error(t('重试启动失败，请稍后再试'))
    } finally {
      setIsRetryingStartup(false)
    }
  }, [isRetryingStartup])

  const handleDeviceBindOpenChange = useCallback(
    (nextOpen: boolean) => {
      setIsDeviceBindOpen(nextOpen)
      if (!nextOpen) {
        setUserForcedOnlineLogin(false)
        setIsLoginForPurchase(false)
        if (loginOpenedForPurchaseRef.current && !regionState.accountLinked) {
          loginOpenedForPurchaseRef.current = false
          toast.info(t('购买道具需要先登录账号'))
        }
      }
    },
    [regionState.accountLinked, setIsDeviceBindOpen]
  )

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

    // 全局初始化和更新工作目录列表监听
    const loadDirectories = async () => {
      try {
        if (typeof window.electronAPI?.getAllWorkspaceDirectories === 'function') {
          const dirs = await window.electronAPI.getAllWorkspaceDirectories()
          useVirtualDirectoryStore.getState().setWorkspaceDirectories(dirs || [])
        }
        if (typeof window.electronAPI?.getCurrentWorkspaceDirectory === 'function') {
          const current = await window.electronAPI.getCurrentWorkspaceDirectory()
          useVirtualDirectoryStore.getState().setCurrentWorkspaceDirectory(current)
        }
      } catch (err) {
        logger.error(LogCategory.RENDERER, '全局初始化加载工作目录列表失败:', err)
      }
    }

    loadDirectories()

    const unsubscribe = window.electronAPI?.onWorkspaceDirectoriesUpdated?.(() => {
      logger.info(LogCategory.RENDERER, '收到工作目录更新事件，全局更新列表并广播 DOM 事件...')
      loadDirectories().then(() => {
        window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
      })
    })

    return () => {
      unsubVirtual()
      unsubAnalyzed()
      if (unsubscribe) unsubscribe()
    }
  }, [])

  const { setTheme } = useTheme()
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

  // Spec §2.4 / Ticket 04：欢迎向导完成且启动阶段判定落定、区域未确认时执行一次性带 2000ms 超时兜底的网络探测分流
  // 必须等待 hasDeterminedPhase === true，防止冷启抢跑锁死 hasStartedProbeRef 导致欢迎向导退出后漏探或误入离线页
  useEffect(() => {
    if (regionState.confirmed) {
      setUserForcedOfflineGateway(false)
      setUserForcedOnlineLogin(false)
      return
    }
    if (
      !shouldTriggerStartupProbe({
        hasDeterminedPhase,
        regionConfirmed: regionState.confirmed,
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
    void probeRegionWithTimeout(() => probeApi(), {
      timeoutMs: RENDERER_PROBE_TIMEOUT_MS
    }).then(outcome => {
      if (isAppMountedRef.current) {
        setProbeOutcome(outcome)
      }
    })
  }, [regionState.confirmed, startupPhase, hasDeterminedPhase])
  // R-11：startupMessage 死状态与 renderStartupScreen 已删除（从未渲染，消除启动期整树重渲染）
  const forceConfigFlagConsumedRef = useRef(false)
  // PRD-0044（S5 提前摘除）：模型下载完成"立即激活"确认弹窗链删除，模型激活归萤核AI引擎独占

  // AI服务状态管理（错误弹窗开合订阅已下沉 LazyMount 边界；回调经 getState 取稳定 action）
  const { initializeAIService } = useAIServiceInitialization()

  // PRD-0044（S5）：模型迁移进度监听与迁移蒙版超时兜底随「内置模型迁移链」整体清退删除。
  // 依据：V4 已取消内置模型，模型下载/迁移完全归萤核AI引擎（engine 项目）自管；
  // 且主进程迁移服务在启动路径恒以 silent=true 运行，`llama/model-migration-progress`
  // 事件在真实运行中永不发送，渲染侧监听器与蒙版均为死链路。

  // PRD-0044（S5 提前摘除）：model-download-complete → 激活确认弹窗监听随激活链删除
  // （事件发送方已随 PRD-0042 llama 清退移除，监听器一并下线）

  const determineStartupPhase = useCallback(
    async (options?: { ignoreForceFlag?: boolean }) => {
      if (!window.electronAPI) {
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
            : Promise.resolve({ forceConfigStage: false })
        ])

        // 立即更新设置 Store，确保 UI 组件能获取到最新的配置值
        // 解决 WelcomeWizard 中获取默认值为空的问题
        useSettingsStore.getState().updateConfig(config)

        const shouldForceConfig =
          !options?.ignoreForceFlag &&
          !forceConfigFlagConsumedRef.current &&
          (startupFlags?.forceConfigStage ?? false)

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
        let installedModules: WelcomeGateModuleLike[] | null = null
        const modularBridge =
          (window.electronAPI as any)?.modularResource || (window as any).modularResource
        if (typeof modularBridge?.list === 'function') {
          try {
            const listRes = await modularBridge.list({ scope: 'installed' })
            if (Array.isArray(listRes)) {
              installedModules = listRes
            }
          } catch (err) {
            logger.warn(LogCategory.RENDERER, '查询已安装基础 AI 引擎失败:', err)
          }
        }

        const gateDecision = resolveWelcomeGateState({
          config,
          installedModules,
          ignoreFirstRunFlag: Boolean(options?.ignoreForceFlag),
          forceConfigStage: shouldForceConfig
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
        const licenseResult = await window.electronAPI!.license.getStatus()

        // 获取 tier 数据中的 can_offline 门控
        // 注意：tierStore.tier 默认值为 UserTier.FREE（真值），不能用 `!tierStore.tier` 判断是否已加载
        let canOffline = false
        try {
          const tierStore = useTierStore.getState()
          await tierStore.fetchProfile?.()
          const { computed_limits } = useTierStore.getState()
          canOffline = computed_limits?.can_offline === true
        } catch (e) {
          logger.warn(LogCategory.RENDERER, '获取 tier 数据失败', e)
        }

        setLicenseInfo({ ...licenseResult, canOffline })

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
    [forceConfigFlagConsumedRef, markPhaseDetermined]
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

  const initializeApplication = useCallback(async () => {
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
      // 关键修复：只有当前阶段仍是 initializing 时才设为 ready，
      // 防止 determineStartupPhase 已将阶段改为 licensing 后被覆盖
      setStartupPhase(prev => (prev === 'initializing' ? 'ready' : prev))
    } catch (error) {
      logger.error(LogCategory.RENDERER, '应用初始化失败:', error)
      // 如果初始化过程中发现授权丢失，由 determineStartupPhase 或 onUnauthorized 监听器处理
      // 此处不再强制设为 ready，而是保留当前状态
    }
  }, [checkAIStatus])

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
        logger.warn(LogCategory.RENDERER, '收到授权失效通知，准备刷新页面:', result.status)
        // 如果当前不在 licensing 阶段，强制刷新整个页面以清理环境
        // 这也避免了在启动阶段的重复刷新循环
        if (startupPhase !== 'licensing') {
          window.location.reload()
          return
        }
        setLicenseInfo(result)
        startupPhaseRef.current = 'licensing'
        setStartupPhase('licensing')
      })
      return () => {
        if (unsubscribe) unsubscribe()
      }
    }
    return undefined
  }, [startupPhase])

  // 渲染端首帧时间点上报（W0-02）
  useEffect(() => {
    return reportRendererStartupMarkAfterPaint('renderer:first-paint')
  }, [])

  useEffect(() => {
    determineStartupPhase()
  }, [determineStartupPhase])

  useEffect(() => {
    if (startupPhase === 'initializing') {
      initializeApplication()
    }
  }, [initializeApplication, startupPhase])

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
      // 极端断连窗口重同步：裸探活不计入熔断（EQ-6）
      void useEngineStore.getState().load({ recordFailure: false })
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
    void tierStore.fetchProfile?.()
    return () => {
      if (typeof cleanup === 'function') {
        cleanup()
      }
    }
  }, [isQueueWindow, isConfigPhase])

  // 主界面就绪后空闲预取工作目录设置弹窗壳（独立队列窗与独立预览窗豁免）
  useEffect(() => {
    if (
      startupPhase !== 'ready' ||
      currentPath === '/queue-window' ||
      currentPath === '/preview-window' ||
      currentPath === '/preview'
    ) {
      return
    }
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(() => prefetchWorkspaceSettingsDialog(), {
        timeout: 3000
      })
      return () => {
        win.cancelIdleCallback?.(idleId)
      }
    }
    const timer = window.setTimeout(() => prefetchWorkspaceSettingsDialog(), 1500)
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
      logger.warn(LogCategory.RENDERER, '收到手动触发的授权失效事件:', result.status)
      if (startupPhase !== 'licensing') {
        window.location.reload()
        return
      }
      setLicenseInfo(result)
      startupPhaseRef.current = 'licensing'
      setStartupPhase('licensing')
    }

    window.addEventListener('app:unauthorized', handleManualUnauthorized as EventListener)
    return () =>
      window.removeEventListener('app:unauthorized', handleManualUnauthorized as EventListener)
  }, [startupPhase])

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
            onComplete={() => {
              localStorage.setItem('languageConfirmed', 'true')
              // 重置探针状态，确保离开欢迎向导后总是基于当前网络执行一次新鲜 region:probe 分流
              hasStartedProbeRef.current = false
              setProbeOutcome(null)
              setUserForcedOfflineGateway(false)
              setUserForcedOnlineLogin(false)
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

  // 进入主界面后，按区域启动分流与防门禁死锁规则决定授权弹层与登录弹层（Spec §2.4 / Ticket 04）
  const gateDecision = resolveGateRoutingDecision({
    hasDeterminedPhase,
    regionConfirmed: regionState.confirmed,
    probeOutcome,
    licenseStatus: licenseInfo?.status,
    licenseSource: licenseInfo?.source,
    userForcedOfflineGateway,
    userForcedOnlineLogin
  })
  const showLicenseOverlay = gateDecision.showLicenseOverlay

  return (
    <ErrorBoundary>
      <div className="app h-screen flex flex-col overflow-hidden">
        <CrossRegionNoticeBanner />
        {regionState.startupPhase === 'degraded' && (
          <div
            data-testid="region-degraded-banner"
            className="relative z-[10050] w-full px-4 py-2 bg-amber-500/15 border-b border-amber-500/30 text-xs text-foreground flex items-center justify-between gap-3 shrink-0"
          >
            <span>{t('部分基础服务启动受阻，您可以点击重试以恢复完整功能。')}</span>
            <button
              type="button"
              data-testid="region-degraded-retry-btn"
              disabled={isRetryingStartup}
              onClick={() => void handleRetryDeferredStartup()}
              className="px-2.5 py-1 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-700 disabled:opacity-60 cursor-pointer shrink-0"
            >
              {isRetryingStartup ? t('正在重试...') : t('立即重试')}
            </button>
          </div>
        )}
        {showLicenseOverlay && (
          <LicenseGateway
            status={(licenseInfo?.status as any) || 'UNAUTHORIZED'}
            error={licenseInfo?.error}
            canOffline={licenseInfo?.canOffline}
            suggestedRegion={probeOutcome?.suggestedRegion}
            onSwitchToOnlineLogin={() => {
              setUserForcedOfflineGateway(false)
              setUserForcedOnlineLogin(true)
              setIsDeviceBindOpen(true)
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
                setUserForcedOfflineGateway(false)
                setUserForcedOnlineLogin(false)
                setIsDeviceBindOpen(false)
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
                setUserForcedOfflineGateway(false)
                setUserForcedOnlineLogin(true)
                setIsDeviceBindOpen(true)
                return 'require_login'
              }

              setUserForcedOfflineGateway(false)
              setUserForcedOnlineLogin(false)
              setIsDeviceBindOpen(false)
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
          {hasMountedVirtual && (
            <KeepAlivePane visible={currentPath.startsWith('/virtual-directory')}>
              <MemoVirtualDirectory />
            </KeepAlivePane>
          )}

          {/* 全域搜索浮层 - GlobalSearchOverlay (单例挂载于 App 顶层) */}
          <GlobalSearchOverlay workspaceDirectory={currentWorkspaceDirectory} />

          {/* 插件中心全局覆盖层 - PluginCenterOverlay (单例挂载于 App 顶层主内容区) */}
          <PluginCenterOverlay />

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
        <LazyMount useOpen={useSystemSettingsOpen} load={loadSystemSettingsDialog} />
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
          open={
            (isDeviceBindOpen || gateDecision.shouldAutoOpenBindModal) &&
            !showLicenseOverlay &&
            (licenseInfo?.status === 'AUTHORIZED' || gateDecision.exemptBindAuthorizedGuard)
          }
          onOpenChange={handleDeviceBindOpenChange}
          allowClose={isLoginForPurchase}
          suggestedRegion={probeOutcome?.suggestedRegion}
          onSwitchToOfflineLicense={() => {
            setUserForcedOnlineLogin(false)
            setUserForcedOfflineGateway(true)
            setIsDeviceBindOpen(false)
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
