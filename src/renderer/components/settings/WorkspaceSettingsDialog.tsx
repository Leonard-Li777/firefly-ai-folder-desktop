import React, {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useContext,
  memo,
  lazy,
  Suspense
} from 'react'
import { UNSAFE_NavigationContext } from 'react-router-dom'
import {
  WorkspaceDirectory,
  WorkspaceConfig,
  WorkspaceConfigReady,
  parseWorkspaceConfig,
  HardwareInfo,
  SettingsCategory
} from '@firefly/types'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter
} from '../ui/alert-dialog'
import { Button } from '../ui/button'
import { useSettingsStore } from '../../stores/settings-store'
import { useVirtualDirectoryStore } from '../../stores/virtual-directory-store'
import { MaterialIcon, cn } from '../../lib/utils'
import { t } from '@app/languages'
import { getEditionPolicy } from '../../../shared/edition/index'
import {
  FolderOpen,
  Sliders,
  Filter,
  HardDrive,
  Sparkles,
  ChevronRight,
  RotateCcw,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Save,
  Loader2
} from 'lucide-react'

import type { WorkspaceAdmissionRulesTabHandle } from './workspace/WorkspaceAdmissionRulesTab'
import type { AuditFilterMode, AuditTargetTab } from './workspace/workspace-audit-helpers'
import { useWorkspaceRuntimeContext } from '../../stores/workspace-runtime-context-store'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { useLayoutSwitcherStore } from '../../stores/layout-switcher-store'
import { useToastStore, toast } from '../common/Toast'
import { getCachedHardwareInfo } from '../../lib/hardware-info-cache'
import {
  computeLocalEffectiveConfig,
  submitWorkspacePolicyMutation,
  getMutationErrorText,
  type DegradationFixAction
} from '../../lib/workspace-policy/workspace-ai-client'

type WorkspaceTabId =
  | 'config_audit'
  | 'basic_ai_engine'
  | 'content_extraction'
  | 'advanced_ai_prompts'
  | 'unit_recognition'
  | 'workspace_plugins'
  | 'pending_backfill'
  | 'ignore_rules'
  | 'maintenance'

import { isWorkspaceTabAllowedInEdition } from '@shared/edition-capabilities'

interface WorkspaceTabInfo {
  id: WorkspaceTabId
  name: string
  icon: string
  description: string
}

// Tab 与向导按需懒加载：memo 放在 lazy loader 的 .then() 内部，确保 forwardRef (rulesTabRef) 透传无损
const LazyWorkspaceSetupWizard = lazy(() =>
  import('./workspace/WorkspaceSetupWizard').then(m => ({
    default: memo(m.WorkspaceSetupWizard)
  }))
)
const MemoizedBasicAIEngineTab = lazy(() =>
  import('./workspace/BasicAIEngineTab').then(m => ({ default: memo(m.BasicAIEngineTab) }))
)
const MemoizedContentExtractionTab = lazy(() =>
  import('./workspace/ContentExtractionTab').then(m => ({ default: memo(m.ContentExtractionTab) }))
)
const MemoizedWorkspaceAdmissionRulesTab = lazy(() =>
  import('./workspace/WorkspaceAdmissionRulesTab').then(m => ({
    default: memo(m.WorkspaceAdmissionRulesTab)
  }))
)
const MemoizedWorkspaceMaintenanceTab = lazy(() =>
  import('./workspace/WorkspaceMaintenanceTab').then(m => ({
    default: memo(m.WorkspaceMaintenanceTab)
  }))
)
const MemoizedWorkspacePluginsTab = lazy(() =>
  import('./workspace/WorkspacePluginsTab').then(m => ({ default: memo(m.WorkspacePluginsTab) }))
)
const MemoizedWorkspacePendingBackfillTab = lazy(() =>
  import('./workspace/WorkspacePendingBackfillTab').then(m => ({
    default: memo(m.WorkspacePendingBackfillTab)
  }))
)
const MemoizedWorkspaceConfigAuditTab = lazy(() =>
  import('./workspace/WorkspaceConfigAuditTab').then(m => ({
    default: memo(m.WorkspaceConfigAuditTab)
  }))
)
const MemoizedAdvancedAIPromptsSettings = lazy(() =>
  import('./advanced-ai-prompts-settings').then(m => ({
    default: memo(m.AdvancedAIPromptsSettings)
  }))
)
const MemoizedUnitRecognitionSettings = lazy(() =>
  import('./unit-recognition-settings').then(m => ({
    default: memo(m.UnitRecognitionSettings)
  }))
)

const WorkspaceTabSkeleton: React.FC = () => (
  <div className="flex-1 p-6 space-y-4 animate-pulse" aria-busy="true">
    <div className="h-5 w-48 rounded bg-muted/70" />
    <div className="h-24 w-full rounded-xl bg-muted/50" />
    <div className="h-24 w-full rounded-xl bg-muted/50" />
  </div>
)

type PendingBackfillSubTab = 'videos' | 'env' | 'av_enhance'

function resolveWorkspaceTabRoute(targetWorkspaceTab: string | null | undefined): {
  tab: WorkspaceTabId
  auditFilterMode: AuditFilterMode
  pendingBackfillSubTab?: PendingBackfillSubTab
  initialHighlightFieldKey?: string
  isWizard: boolean
} {
  if (!targetWorkspaceTab) {
    return { tab: 'maintenance', auditFilterMode: 'all', isWizard: false }
  }
  if (targetWorkspaceTab === 'wizard') {
    return { tab: 'maintenance', auditFilterMode: 'all', isWizard: true }
  }
  if (targetWorkspaceTab === 'maintenance:remove_workspace') {
    return {
      tab: 'maintenance',
      auditFilterMode: 'all',
      initialHighlightFieldKey: 'remove_workspace',
      isWizard: false
    }
  }
  if (targetWorkspaceTab === 'config_audit:custom') {
    return { tab: 'config_audit', auditFilterMode: 'custom', isWizard: false }
  }
  if (targetWorkspaceTab === 'config_audit:degraded') {
    return { tab: 'config_audit', auditFilterMode: 'degraded', isWizard: false }
  }
  if (targetWorkspaceTab === 'config_audit') {
    return { tab: 'config_audit', auditFilterMode: 'all', isWizard: false }
  }
  if (targetWorkspaceTab === 'pending_backfill:videos') {
    return {
      tab: 'pending_backfill',
      auditFilterMode: 'all',
      pendingBackfillSubTab: 'videos',
      isWizard: false
    }
  }
  if (targetWorkspaceTab === 'pending_backfill:env') {
    return {
      tab: 'pending_backfill',
      auditFilterMode: 'all',
      pendingBackfillSubTab: 'env',
      isWizard: false
    }
  }
  if (targetWorkspaceTab === 'pending_backfill:av_enhance') {
    return {
      tab: 'pending_backfill',
      auditFilterMode: 'all',
      pendingBackfillSubTab: 'av_enhance',
      isWizard: false
    }
  }
  const tabKey =
    targetWorkspaceTab === 'admission' || targetWorkspaceTab === 'admission_rules'
      ? 'ignore_rules'
      : targetWorkspaceTab === 'recovery_queue'
        ? 'pending_backfill'
        : targetWorkspaceTab === 'custom_prompts' || targetWorkspaceTab === 'prompts'
          ? 'advanced_ai_prompts'
          : targetWorkspaceTab
  return { tab: tabKey as WorkspaceTabId, auditFilterMode: 'all', isWizard: false }
}

/**
 * 工作目录独立设置对话框 (WorkspaceSettingsDialog)
 *
 * 核心架构 (TASK-07 ~ TASK-11)：
 * 1. 物理层解耦：完全独立于系统设置，专属于具体工作目录的配置；
 * 2. 左侧一级导航为各配置项 Tab 竖向列表；右侧内容区顶部为工作目录列表横向切换条
 *    （支持在所有已添加的工作目录之间自由切换，默认选中当前活动目录，两者位置互换对齐）；
 * 3. 右侧内容区二级 Tab 菜单：目录维护与安全重置（首个 Tab）、检索式引擎、文件内容萃取、文件准入与包含排除；
 * 4. 极简向导流转：
 *    - 当工作区为 pending 时，首先进入 WorkspaceSetupWizard；
 *    - 点击「完成并开始分析」自动持久化 ready 并关闭弹窗；
 *    - 点击「深度自定义设置 ➔」就地切换至 4-Tab 高级模式；
 */
export const WorkspaceSettingsDialog: React.FC = () => {
  const navigationContext = useContext(UNSAFE_NavigationContext)
  const isOpen = useSettingsStore(s => s.isWorkspaceSettingsOpen)
  const closeSettings = useSettingsStore(s => s.closeWorkspaceSettings)
  const openSystemSettings = useSettingsStore(s => s.openSystemSettings)
  const targetWorkspaceId = useSettingsStore(s => s.targetWorkspaceId)
  const targetWorkspaceTab = useSettingsStore(s => s.targetWorkspaceTab)

  // SLICE-08：渲染进程运行时上下文（contextEpoch 单调递增广播）
  // 弹窗打开时初始化快照并订阅推送；关闭时释放订阅
  const runtimeSnapshot = useWorkspaceRuntimeContext(s => s.snapshot)
  const initializeRuntime = useWorkspaceRuntimeContext(s => s.initialize)
  const disposeRuntime = useWorkspaceRuntimeContext(s => s.dispose)
  const refreshRuntime = useWorkspaceRuntimeContext(s => s.refresh)

  // 从 virtual directory store 获取工作目录列表与当前活动目录
  const workspaceDirectories = useVirtualDirectoryStore(s => s.workspaceDirectories)
  const currentWorkspace = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const setWorkspaceDirectories = useVirtualDirectoryStore(s => s.setWorkspaceDirectories)

  // 外部路由目标与本次打开会话的手动切换态解耦：
  // 渲染期同步派生生效值，关闭弹窗时清空手动切换态与 visitedTabs，彻底消除 EQ-4 粘性挂载下的陈旧状态与双次握手风暴
  const [manualWorkspaceId, setManualWorkspaceId] = useState<number | null>(null)
  const [manualTab, setManualTab] = useState<WorkspaceTabId | null>(null)
  const [manualAuditFilterMode, setManualAuditFilterMode] = useState<AuditFilterMode | null>(null)
  const [manualWizardMode, setManualWizardMode] = useState<boolean | null>(null)
  const [isWizardDismissed, setIsWizardDismissed] = useState<boolean>(false)
  const [wizardStep, setWizardStep] = useState<1 | 2>(1)
  const [hardwareInfo, setHardwareInfo] = useState<HardwareInfo | null>(null)
  const [visitedTabs, setVisitedTabs] = useState<Set<WorkspaceTabId>>(() => new Set())
  const [highlightedFieldKey, setHighlightedFieldKey] = useState<string | null>(null)
  const [highlightSeq, setHighlightSeq] = useState<number>(0)

  const routeState = useMemo(
    () => resolveWorkspaceTabRoute(targetWorkspaceTab),
    [targetWorkspaceTab]
  )
  const effectiveWorkspaceId =
    manualWorkspaceId ??
    targetWorkspaceId ??
    currentWorkspace?.id ??
    workspaceDirectories[0]?.id ??
    null
  const activeTab: WorkspaceTabId = manualTab ?? routeState.tab
  const auditFilterMode: AuditFilterMode = manualAuditFilterMode ?? routeState.auditFilterMode
  const isManualWizardMode = manualWizardMode ?? false
  const effectiveVisitedTabs = useMemo(() => {
    if (visitedTabs.has(activeTab)) return visitedTabs
    const next = new Set(visitedTabs)
    next.add(activeTab)
    return next
  }, [visitedTabs, activeTab])

  // 引用规则管理 Tab 暴露的脏状态与操作 Handle
  const rulesTabRef = React.useRef<WorkspaceAdmissionRulesTabHandle>(null)

  // 美化的未保存规则确认对话框状态与挂起的离开动作
  const [showUnsavedConfirmDialog, setShowUnsavedConfirmDialog] = useState(false)
  const [isSavingOnConfirm, setIsSavingOnConfirm] = useState(false)
  const pendingActionRef = React.useRef<(() => void | Promise<void>) | null>(null)

  /**
   * 离开准入规则 Tab 或关闭设置弹窗前置检查：
   * 若规则已修改但用户未点击右上角的「保存包含与排除规则」，则弹出美化 React 确认对话框询问用户是否保存
   */
  const requestLeaveAction = (action: () => void | Promise<void>) => {
    if (rulesTabRef.current?.isDirty()) {
      pendingActionRef.current = action
      setShowUnsavedConfirmDialog(true)
    } else {
      void action()
    }
  }

  // 美化弹窗中点击【保存并继续】
  const handleConfirmSave = async () => {
    setIsSavingOnConfirm(true)
    try {
      const ok = await rulesTabRef.current?.save()
      if (ok) {
        setShowUnsavedConfirmDialog(false)
        const nextAction = pendingActionRef.current
        pendingActionRef.current = null
        if (nextAction) {
          await nextAction()
        }
      }
    } finally {
      setIsSavingOnConfirm(false)
    }
  }

  // 美化弹窗中点击【不保存】（放弃本次修改并继续离开）
  const handleConfirmDiscard = async () => {
    rulesTabRef.current?.discard()
    setShowUnsavedConfirmDialog(false)
    const nextAction = pendingActionRef.current
    pendingActionRef.current = null
    if (nextAction) {
      await nextAction()
    }
  }

  // 美化弹窗中点击【取消】（留在当前页面继续编辑）
  const handleConfirmCancel = () => {
    pendingActionRef.current = null
    setShowUnsavedConfirmDialog(false)
  }

  const handleRequestClose = () => {
    if (parsedConfig.status === 'pending') {
      ensureDefaultReadyConfig().catch(err => {
        console.warn('[WorkspaceSettingsDialog] 关闭弹窗补齐默认就绪配置失败:', err)
      })
    }
    requestLeaveAction(() => closeSettings())
  }

  const handleTabChange = (tabId: WorkspaceTabId) => {
    if (tabId === activeTab) return
    requestLeaveAction(() => {
      setHighlightedFieldKey(null)
      setManualTab(tabId)
    })
  }

  const handleOpenAuditWithFilter = (mode: AuditFilterMode) => {
    requestLeaveAction(() => {
      setHighlightedFieldKey(null)
      setManualAuditFilterMode(mode)
      setManualTab('config_audit')
    })
  }

  const handleNavigateAuditField = (targetTab: AuditTargetTab, fieldKey: string) => {
    requestLeaveAction(() => {
      setHighlightedFieldKey(fieldKey)
      setHighlightSeq(prev => prev + 1)
      setManualTab(targetTab)
    })
  }

  const handleWorkspaceChange = (val: string) => {
    const nextId = Number(val)
    if (nextId === effectiveWorkspaceId) return
    requestLeaveAction(() => {
      setHighlightedFieldKey(null)
      setManualWorkspaceId(nextId)
      setManualWizardMode(false)
      setIsWizardDismissed(false)
      setWizardStep(1)
    })
  }

  const handleRunWizard = () => {
    requestLeaveAction(() => {
      setHighlightedFieldKey(null)
      setIsWizardDismissed(false)
      setManualWizardMode(true)
      setWizardStep(1)
    })
  }

  // 1. 弹窗关闭时重置本次会话手动切换态与 visitedTabs，确保下次跨工作区/定向 Tab 重开零陈旧状态；
  // 弹窗打开且携带子路由高亮锚点（如 maintenance:remove_workspace）时触发一次自动滚动与聚焦高亮
  useEffect(() => {
    if (!isOpen) {
      setManualWorkspaceId(null)
      setManualTab(null)
      setManualAuditFilterMode(null)
      setManualWizardMode(null)
      setIsWizardDismissed(false)
      setWizardStep(1)
      setVisitedTabs(new Set())
      setHighlightedFieldKey(null)
      return
    }
    if (routeState.initialHighlightFieldKey) {
      setHighlightedFieldKey(routeState.initialHighlightFieldKey)
      setHighlightSeq(prev => prev + 1)
    }
  }, [isOpen, routeState.initialHighlightFieldKey])

  // 2. 加载硬件信息（走渲染端单例缓存，避免每次打开重复 IPC）
  useEffect(() => {
    if (!isOpen) return
    let active = true
    void getCachedHardwareInfo().then(hw => {
      if (active) setHardwareInfo(hw)
    })
    return () => {
      active = false
    }
  }, [isOpen])

  // 2b. SLICE-08：弹窗打开时握手运行时上下文快照并订阅推送，关闭时仅释放本弹窗引用（不错杀 Footer）
  useEffect(() => {
    if (!isOpen) return
    void initializeRuntime(effectiveWorkspaceId)
    return () => {
      disposeRuntime()
    }
  }, [isOpen, effectiveWorkspaceId, initializeRuntime, disposeRuntime])

  // 记录当前会话访问过的 Tab 以实现 Keep-Alive
  useEffect(() => {
    if (!isOpen) return
    setVisitedTabs(prev => {
      if (prev.has(activeTab)) return prev
      const next = new Set(prev)
      next.add(activeTab)
      return next
    })
  }, [isOpen, activeTab])

  // 当前选中的 Workspace 实体
  const activeWorkspace = useMemo<WorkspaceDirectory | null>(() => {
    if (effectiveWorkspaceId == null) return currentWorkspace || workspaceDirectories[0] || null
    return workspaceDirectories.find(w => w.id === effectiveWorkspaceId) || currentWorkspace || null
  }, [effectiveWorkspaceId, workspaceDirectories, currentWorkspace])

  // 当前选中的工作区配置状态
  const parsedConfig = useMemo<WorkspaceConfig>(() => {
    if (!activeWorkspace) return { schemaVersion: 1, status: 'pending' }
    return parseWorkspaceConfig(activeWorkspace.workspace_config)
  }, [activeWorkspace?.workspace_config])

  // SLICE-08：本地隔离版三态仲裁（Group A 合流前过渡实现）
  // 单次派生三桶计数与目录插件状态，驱动顶栏三态总览横幅与第 5 Tab。
  // search_free（萤核千寻）彻底剥离工作流体系，强制视为无绑定工作流。
  const editionPolicy = getEditionPolicy()
  const hasWorkflowEngine = editionPolicy.hasCapability('workflow_engine')
  const hasMultiWorkspace = editionPolicy.hasCapability('multi_workspace')
  const hasBoundWorkflow =
    hasWorkflowEngine && parsedConfig.status === 'ready' && parsedConfig.workflowId != null
  const resolvedEffectiveConfig = useMemo(() => {
    if (parsedConfig.status !== 'ready') return null
    return computeLocalEffectiveConfig({
      parsedConfig,
      runtimeSnapshot
    })
  }, [parsedConfig, runtimeSnapshot])
  const effectiveSummary = resolvedEffectiveConfig?.summary ?? {
    defaultCount: 0,
    userCustomCount: 0,
    degradedCount: 0
  }
  const pluginsRecord = resolvedEffectiveConfig?.plugins ?? {}

  // 判断是否应该展示设置向导：
  // 仅在用户显式要求向导模式（targetWorkspaceTab === 'wizard' 或手动点击运行向导）且未点击跳过时展示向导；
  // 即使工作区未绑定工作流（isPending），只要用户是打开工作目录设置，均允许直接进入 4-Tab 高级设置。
  const isPending = parsedConfig.status === 'pending'
  const showWizard =
    hasWorkflowEngine && !isWizardDismissed && (isManualWizardMode || routeState.isWizard)

  // 确保当前工作区就绪为默认配置（若处于 pending，保存为默认 AI 策略且未绑定工作流）
  const ensureDefaultReadyConfig = async () => {
    if (activeWorkspace?.id != null && parsedConfig.status === 'pending') {
      try {
        // SLICE-08：pending → ready 初始化也统一走补丁通道（restoreWorkflowDefault）
        // 不再整份拼装 WorkspaceConfigReady 直写 updateWorkspaceConfig
        const result = await submitWorkspacePolicyMutation(activeWorkspace.id!, {
          restoreWorkflowDefault: true
        })
        if (!result.success) {
          console.warn(
            '[WorkspaceSettingsDialog] 持久化默认就绪配置失败:',
            result.error ?? 'UNKNOWN'
          )
          return
        }
        await refreshWorkspaceData()
      } catch (err) {
        console.warn('[WorkspaceSettingsDialog] 持久化默认就绪配置失败:', err)
      }
    }
  }

  // 用户点击【跳过向导】：退出向导模式，进入 4-Tab 高级设置，并持久化默认就绪配置（不绑定工作流）
  const handleSkipWizard = async () => {
    setManualWizardMode(false)
    setIsWizardDismissed(true)
    await ensureDefaultReadyConfig()
  }

  // 刷新工作区列表数据
  const refreshWorkspaceData = useCallback(async () => {
    try {
      if (window.electronAPI?.getAllWorkspaceDirectories) {
        const dirs = await window.electronAPI.getAllWorkspaceDirectories()
        if (dirs) {
          setWorkspaceDirectories(dirs)
          // 若当前活跃工作区存在，同步刷新 store 中 currentWorkspaceDirectory
          if (currentWorkspace?.id) {
            const freshCurrent = dirs.find(d => d.id === currentWorkspace.id)
            if (freshCurrent) {
              useVirtualDirectoryStore.getState().setCurrentWorkspaceDirectory(freshCurrent)
            }
          }
        }
      }
    } catch (err) {
      console.warn('[WorkspaceSettingsDialog] 刷新工作目录失败:', err)
    }
  }, [currentWorkspace?.id])

  // 4-Tab 完整还原定义 (目录维护、检索式引擎、文件内容萃取、忽略规则)
  // 内置常驻项：目录维护与安全重置、检索式引擎、文件准入与包含排除；
  // 文件内容萃取仍依据已激活插件动态挂载 (Spec §5.2)。
  // 「目录维护与安全重置」为首个 Tab，且为 activeTab 默认值与 visitedTabs 初值。
  // 「检索式引擎」必须常驻：插件中心配置锚点 (targetTab: 'basic_ai_engine') 仍指向它。
  // 若按插件激活状态过滤，全新安装或插件未激活时会出现「入口消失但内容仍在」、
  // 且 activeTab 指向不可见 Tab 的断裂，用户无法再进入检索式引擎设置。
  const tabs: WorkspaceTabInfo[] = useMemo(() => {
    const allTabs: WorkspaceTabInfo[] = [
      {
        id: 'maintenance',
        name: t('目录维护与安全重置'),
        icon: 'folder_open',
        description: t('重新运行向导与两段式安全重置')
      },
      {
        id: 'config_audit',
        name: t('配置审计'),
        icon: 'fact_check',
        description: t('全量参数生效对照与快捷定位')
      },
      {
        id: 'basic_ai_engine',
        name: t('检索式引擎'),
        icon: 'tune',
        description: t('分析模式与视频画面提取')
      },
      {
        id: 'content_extraction',
        name: t('文件内容萃取'),
        icon: 'document_scanner',
        description: t('文字提取清晰度与首页封面图')
      },
      {
        id: 'advanced_ai_prompts',
        name: t('生成式提示词'),
        icon: 'auto_awesome',
        description: t('质量评分与标签智能生成提示词')
      },
      {
        id: 'unit_recognition',
        name: t('最小单元识别'),
        icon: 'account_tree',
        description: t('识别工程项目、专辑或系列文件为整体单元（可覆盖全局设置）')
      },
      {
        id: 'workspace_plugins',
        name: t('目录插件配置'),
        icon: 'extension',
        description: t('按当前目录单独开关语音听写与敏感图识别等组件')
      },
      {
        id: 'pending_backfill',
        name: t('待补分析文件'),
        icon: 'pending_actions',
        description: t('管理长视频空闲补全与环境恢复待补任务')
      },
      {
        id: 'ignore_rules',
        name: t('文件准入与包含排除'),
        icon: 'filter',
        description: t('包含规则与排除规则可同时设置、叠加生效')
      }
    ]

    // SLICE-08：完整版常驻全量 Tab；萤核千寻（search_free）按版本契约仅保留 3 个核心 Tab
    return allTabs.filter(tab => isWorkspaceTabAllowedInEdition(tab.id))
  }, [])

  // 统一处理三态降级一键引导动作（插件中心 / 文档封面 Tab / 专业版升级）
  // 【跳转归一铁律】install/enable/fix_global_plugin 三类组件级修复必须直达
  // 插件中心覆盖层（可带 pluginId 定位到对应插件详情），严禁误跳生成式 AI 引擎
  // 设置页 —— 引擎页只有 open_generative_engine / switch_to_gemma_unified 两类
  // 引擎级动作合法。
  const handleDegradationFixAction = (action: DegradationFixAction, pluginId?: string) => {
    switch (action) {
      case 'open_generative_engine':
      case 'switch_to_gemma_unified':
        closeSettings()
        openSystemSettings(SettingsCategory.AI_ENGINE_CONFIG)
        break
      case 'install_global_plugin':
      case 'enable_global_plugin':
      case 'fix_global_plugin': {
        closeSettings()
        void Promise.resolve(usePluginCenterStore.getState().openOverlay()).then(() => {
          if (pluginId) {
            usePluginCenterStore.getState().setConfiguringModuleId(pluginId)
          }
        })
        break
      }
      case 'install_libreoffice':
        setManualTab('content_extraction')
        break
      case 're_enable_parent_plugin':
        setManualTab('workspace_plugins')
        break
      case 'open_pro_upgrade':
        closeSettings()
        openSystemSettings(SettingsCategory.GENERAL)
        break
      default:
        break
    }
  }

  if (!isOpen) return null

  return (
    <Dialog open={isOpen} onOpenChange={open => !open && void handleRequestClose()}>
      <DialogContent className="max-w-7xl sm:max-w-7xl w-[94vw] h-[90vh] sm:h-[86vh] flex flex-col gap-0 p-0 bg-background dark:bg-card text-foreground border-4 border-border rounded-2xl shadow-2xl transform-gpu [contain:content]">
        {/* 顶部 Header：向导模式下直接融合替换为「工作目录工作流向导」标题与步骤指示条，节省小屏纵向空间 (pr-12~16 预留右上角关闭按钮) */}
        {activeWorkspace && showWizard ? (
          <DialogHeader className="pl-4 sm:pl-5 pr-12 sm:pr-14 py-2.5 border-b flex-shrink-0 flex flex-row items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <div className="w-7 h-7 rounded-lg bg-primary/10 text-primary flex items-center justify-center font-bold text-xs shrink-0 shadow-2xs">
                FF
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <DialogTitle className="text-sm sm:text-base font-bold leading-tight">
                    {t('工作目录工作流向导')}
                  </DialogTitle>
                  <span
                    className={cn(
                      'text-[11px] font-semibold px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0',
                      isPending
                        ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                        : 'bg-green-500/15 text-green-600 dark:text-green-400'
                    )}
                  >
                    {isPending ? (
                      <>
                        <Clock className="w-3 h-3" />
                        <span>{t('未绑定工作流')}</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-3 h-3" />
                        <span>{t('已就绪')}</span>
                      </>
                    )}
                  </span>
                </div>
                <DialogDescription className="text-[11px] text-muted-foreground truncate mt-0.5">
                  {activeWorkspace.path}
                </DialogDescription>
              </div>
            </div>

            {/* 融合步骤胶囊指示器 */}
            <div className="flex items-center gap-1.5 text-xs font-semibold shrink-0">
              <button
                type="button"
                className={cn(
                  'flex items-center gap-1.5 px-2.5 py-1 rounded-full transition-all cursor-pointer',
                  wizardStep === 1
                    ? 'bg-primary text-primary-foreground shadow-xs'
                    : 'bg-emerald-600 text-white shadow-2xs'
                )}
                onClick={() => setWizardStep(1)}
              >
                <span className="w-4 h-4 rounded-full bg-white/20 flex items-center justify-center text-[10px]">
                  1
                </span>
                <span>{t('选择工作流')}</span>
              </button>
              <div className="w-4 h-0.5 bg-border/80" />
              <div
                className={cn(
                  'flex items-center gap-1.5 px-2.5 py-1 rounded-full transition-all',
                  wizardStep === 2
                    ? 'bg-primary text-primary-foreground shadow-xs'
                    : 'bg-muted text-muted-foreground'
                )}
              >
                <span className="w-4 h-4 rounded-full bg-black/10 dark:bg-white/10 flex items-center justify-center text-[10px]">
                  2
                </span>
                <span>{t('包含与排除规则确认')}</span>
              </div>
            </div>
          </DialogHeader>
        ) : (
          <DialogHeader className="pl-6 pr-14 sm:pr-16 py-3.5 border-b flex-shrink-0 flex flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0 flex-1">
              <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <MaterialIcon icon="folder_special" className="text-xl" />
              </div>

              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <DialogTitle className="text-lg font-bold">{t('工作目录设置')}</DialogTitle>

                  {/* 状态徽标 */}
                  {activeWorkspace && (
                    <span
                      className={cn(
                        'text-[11px] font-semibold px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0',
                        isPending
                          ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                          : 'bg-green-500/15 text-green-600 dark:text-green-400'
                      )}
                    >
                      {isPending ? (
                        <>
                          <Clock className="w-3 h-3" />
                          <span>{t('未绑定工作流')}</span>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="w-3 h-3" />
                          <span>{t('已就绪')}</span>
                        </>
                      )}
                    </span>
                  )}
                </div>

                <DialogDescription className="text-xs text-muted-foreground truncate mt-0.5">
                  {activeWorkspace ? activeWorkspace.path : t('针对当前所选工作目录独立生效')}
                </DialogDescription>
              </div>
            </div>

            {/* SLICE-08：三态配置总览横幅（向导模式与 search_free 版隐藏；未绑定工作流切换为通用配置文案） */}
            {activeWorkspace && !showWizard && hasWorkflowEngine && (
              <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                {/* 主题归属标识：已绑定显示工作流名称，未绑定显式显示通用配置 */}
                {hasBoundWorkflow ? (
                  <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                    {(parsedConfig.status === 'ready'
                      ? (parsedConfig as unknown as { workflowName?: string }).workflowName
                      : undefined) || t('已绑定工作流')}
                  </span>
                ) : (
                  <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                    {t('未绑定工作流（通用配置）')}
                  </span>
                )}

                {/* 🔵 基础计数胶囊：已绑定工作流显示「工作流默认」，未绑定显示「默认配置」，点击直达配置审计 */}
                <button
                  type="button"
                  onClick={() => handleOpenAuditWithFilter('all')}
                  title={t('点击在配置审计中查看全部参数')}
                  className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-500/20 dark:text-blue-400 transition-colors cursor-pointer"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-blue-500" aria-hidden="true" />
                  {hasBoundWorkflow ? t('工作流默认') : t('默认配置')}
                  <span className="font-semibold">{effectiveSummary.defaultCount}</span>
                </button>

                {/* 🟣 用户自定义（>0 时展示，点击直达配置审计并筛选仅已自定义） */}
                {effectiveSummary.userCustomCount > 0 && (
                  <button
                    type="button"
                    onClick={() => handleOpenAuditWithFilter('custom')}
                    title={t('点击在配置审计中查看已自定义项')}
                    className="inline-flex items-center gap-1 rounded-full bg-purple-500/10 px-2 py-0.5 text-[11px] font-medium text-purple-600 hover:bg-purple-500/20 dark:text-purple-400 transition-colors cursor-pointer"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-purple-500" aria-hidden="true" />
                    {t('用户自定义')}
                    <span className="font-semibold">{effectiveSummary.userCustomCount}</span>
                  </button>
                )}

                {/* ⚠ 环境自动降级（按根因去重后 >0 时琥珀色惊叹号醒目展示，点击直达配置审计并筛选仅受限降级） */}
                {effectiveSummary.degradedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => handleOpenAuditWithFilter('degraded')}
                    title={t('点击在配置审计中查看受限降级项')}
                    className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 hover:bg-amber-500/25 dark:text-amber-300 transition-colors cursor-pointer"
                  >
                    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    {t('环境自动降级')}
                    <span className="font-semibold">{effectiveSummary.degradedCount}</span>
                  </button>
                )}

                {/* 全量重置按钮：已绑定显示「恢复工作流默认」，未绑定显示「跟随全局设置」 */}
                {parsedConfig.status === 'ready' && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      void submitWorkspacePolicyMutation(activeWorkspace.id!, {
                        restoreWorkflowDefault: true
                      })
                        .then(result => {
                          if (result.success) {
                            useLayoutSwitcherStore.getState().clearUserLayout(activeWorkspace.id!)
                            toast.success(
                              hasBoundWorkflow ? t('已恢复工作流默认配置') : t('已恢复跟随全局设置')
                            )
                            void refreshWorkspaceData()
                            void refreshRuntime()
                          } else {
                            toast.error(getMutationErrorText(result, t('恢复默认配置失败')))
                          }
                        })
                        .catch(err => {
                          console.warn('[WorkspaceSettingsDialog] 恢复默认配置异常:', err)
                          toast.error(err instanceof Error ? err.message : t('恢复默认配置失败'))
                        })
                    }}
                  >
                    <RotateCcw className="mr-1 h-3 w-3" />
                    {hasBoundWorkflow ? t('恢复工作流默认') : t('跟随全局设置')}
                  </Button>
                )}
              </div>
            )}
          </DialogHeader>
        )}

        {/* 主体内容区 */}
        <div className="flex flex-1 overflow-hidden">
          {!activeWorkspace ? (
            <div className="flex-1 flex items-center justify-center p-8 text-muted-foreground text-sm">
              {t('暂未添加任何工作目录，请先在主界面添加工作目录。')}
            </div>
          ) : showWizard ? (
            /* 1. 向导流转视图 (WorkspaceSetupWizard，按需懒加载) */
            <div className="flex-1 flex flex-col overflow-hidden bg-background">
              <Suspense fallback={<WorkspaceTabSkeleton />}>
                <LazyWorkspaceSetupWizard
                  workspace={activeWorkspace}
                  hardwareInfo={hardwareInfo}
                  step={wizardStep}
                  onStepChange={setWizardStep}
                  hideHeader={true}
                  onSkip={handleSkipWizard}
                  onFinish={async (mode, readyConfig) => {
                    const prevWorkflowId =
                      parsedConfig.status === 'ready' ? (parsedConfig.workflowId ?? null) : null
                    const prevOverrides =
                      parsedConfig.status === 'ready' && parsedConfig.overrides
                        ? { ...parsedConfig.overrides }
                        : undefined
                    const rawPrevPluginOverrides =
                      parsedConfig.status === 'ready'
                        ? (parsedConfig as unknown as { pluginOverrides?: Record<string, boolean> })
                            .pluginOverrides
                        : undefined
                    const prevPluginOverrides =
                      rawPrevPluginOverrides && Object.keys(rawPrevPluginOverrides).length > 0
                        ? { ...rawPrevPluginOverrides }
                        : undefined
                    const nextWorkflowId =
                      readyConfig?.status === 'ready' ? (readyConfig.workflowId ?? null) : null
                    const targetWorkspaceId = activeWorkspace.id

                    await refreshWorkspaceData()
                    void refreshRuntime()

                    if (targetWorkspaceId != null) {
                      useLayoutSwitcherStore.getState().clearUserLayout(targetWorkspaceId)
                    }

                    // 切换工作流时提供非阻断 [撤销] Toast，允许一键还原原工作流、参数覆盖与插件覆盖
                    if (
                      targetWorkspaceId != null &&
                      prevWorkflowId !== nextWorkflowId &&
                      (prevWorkflowId !== null ||
                        (prevOverrides && Object.keys(prevOverrides).length > 0) ||
                        Boolean(prevPluginOverrides))
                    ) {
                      useToastStore.getState().addToast({
                        type: 'info',
                        message: t('已切换工作流配置，原有自定义参数已重置'),
                        duration: 8000,
                        action: {
                          label: t('撤销'),
                          onClick: () => {
                            void submitWorkspacePolicyMutation(targetWorkspaceId, {
                              workflowId: prevWorkflowId,
                              ...(prevOverrides && Object.keys(prevOverrides).length > 0
                                ? { overridePatch: prevOverrides }
                                : {}),
                              ...(prevPluginOverrides
                                ? { pluginOverridePatch: prevPluginOverrides }
                                : {})
                            })
                              .then(res => {
                                if (res.success) {
                                  useLayoutSwitcherStore
                                    .getState()
                                    .clearUserLayout(targetWorkspaceId)
                                  toast.success(t('已恢复切换前的工作流与参数配置'))
                                  void refreshWorkspaceData()
                                  void refreshRuntime()
                                } else {
                                  toast.error(getMutationErrorText(res, t('撤销失败')))
                                }
                              })
                              .catch(err => {
                                console.warn('[WorkspaceSettingsDialog] 撤销工作流切换异常:', err)
                                toast.error(err instanceof Error ? err.message : t('撤销失败'))
                              })
                          }
                        }
                      })
                    }

                    if (mode === 'complete') {
                      // 向导最后一步点击「立即应用并进入工作目录」：确保当前工作区已切换至目标目录，并跳转真实目录页
                      const latestDirs = useVirtualDirectoryStore.getState().workspaceDirectories
                      const freshTarget =
                        (targetWorkspaceId != null
                          ? latestDirs.find(d => d.id === targetWorkspaceId)
                          : undefined) ?? activeWorkspace
                      const currentDir =
                        useVirtualDirectoryStore.getState().currentWorkspaceDirectory
                      if (freshTarget && freshTarget.id !== currentDir?.id) {
                        try {
                          await window.electronAPI?.setCurrentWorkspaceDirectory?.(freshTarget.path)
                        } catch (err) {
                          console.warn('[WorkspaceSettingsDialog] 切换当前工作目录失败:', err)
                        }
                        useVirtualDirectoryStore
                          .getState()
                          .setCurrentWorkspaceDirectory(freshTarget)
                      }
                      closeSettings()
                      navigationContext?.navigator?.push('/real-directory')
                    } else {
                      // 切入深度自定义模式：直达「文件准入与包含排除」Tab
                      setManualWizardMode(false)
                      setIsWizardDismissed(true)
                      setManualTab('ignore_rules')
                    }
                  }}
                />
              </Suspense>
            </div>
          ) : (
            /* 2. 常态 4-Tab 高级设置视图 */
            <>
              {/* 一级导航：左侧配置项 Tab 竖向列表（样式对齐全局设置页面主副标题导航） */}
              <div className="w-56 border-r flex flex-col flex-shrink-0 bg-muted/40">
                <nav className="p-3 space-y-1.5 overflow-y-auto flex-1">
                  {tabs.map(tab => {
                    const isActive = activeTab === tab.id
                    return (
                      <Button
                        key={tab.id}
                        variant={isActive ? 'default' : 'ghost'}
                        title={tab.description}
                        className={cn(
                          'w-full justify-start text-left h-auto p-2.5 whitespace-break-spaces transition-all duration-200',
                          isActive && 'bg-primary text-primary-foreground shadow-sm scale-[1.01]',
                          !isActive &&
                            'hover:bg-muted/60 text-muted-foreground hover:text-foreground'
                        )}
                        onClick={() => void handleTabChange(tab.id)}
                      >
                        <div className="flex items-start gap-2.5 w-full min-w-0">
                          <MaterialIcon icon={tab.icon} className="text-base shrink-0 mt-0.5" />
                          <div className="flex-1 min-w-0">
                            <div className="font-semibold text-xs leading-snug">{tab.name}</div>
                            <div
                              className={cn(
                                'text-[11px] mt-0.5 line-clamp-1 opacity-80',
                                isActive ? 'text-primary-foreground' : 'text-muted-foreground'
                              )}
                            >
                              {tab.description}
                            </div>
                          </div>
                        </div>
                      </Button>
                    )
                  })}
                </nav>
              </div>

              {/* 右侧内容区：顶部工作目录列表（横向切换条） + Tab 内容 (Keep-Alive 保活) */}
              <div className="flex-1 flex flex-col overflow-hidden bg-background">
                {/* 工作目录列表（横向标签栏，萤核千寻单工作目录模式隐藏） */}
                {hasMultiWorkspace && (
                  <div className="flex-shrink-0 px-4 pt-2.5 border-b border-border/60 overflow-x-auto">
                    <div className="flex items-center gap-1.5">
                      {workspaceDirectories.map(ws => {
                        const isActive = activeWorkspace?.id === ws.id
                        return (
                          <Button
                            key={ws.id}
                            variant="ghost"
                            size="sm"
                            title={ws.path}
                            className={cn(
                              'relative h-9 px-3.5 text-xs font-semibold whitespace-nowrap rounded-t-md rounded-b-none border-b-2 transition-all duration-200',
                              isActive
                                ? 'text-primary border-primary bg-primary/5'
                                : 'text-muted-foreground border-transparent hover:text-foreground hover:bg-muted/60'
                            )}
                            onClick={() => void handleWorkspaceChange(String(ws.id))}
                          >
                            <div className="flex items-center gap-1.5">
                              <FolderOpen className="text-base shrink-0" />
                              <span>{ws.name}</span>
                            </div>
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* Tab 内容区 (Keep-Alive 保活 + Tab 级按需懒加载) */}
                <div className="flex-1 flex flex-col overflow-hidden">
                  {effectiveVisitedTabs.has('config_audit') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-hidden',
                        activeTab !== 'config_audit' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedWorkspaceConfigAuditTab
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          resolvedEffectiveConfig={resolvedEffectiveConfig}
                          runtimeSnapshot={runtimeSnapshot}
                          hasBoundWorkflow={hasBoundWorkflow}
                          filterMode={auditFilterMode}
                          onFilterModeChange={setManualAuditFilterMode}
                          onNavigateToField={handleNavigateAuditField}
                          onFixAction={handleDegradationFixAction}
                          onRerunWizard={handleRunWizard}
                          onApplyDefaultReady={() => {
                            void ensureDefaultReadyConfig()
                          }}
                          onMutationSuccess={() => {
                            void refreshWorkspaceData()
                            void refreshRuntime()
                          }}
                        />
                      </Suspense>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('basic_ai_engine') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-hidden',
                        activeTab !== 'basic_ai_engine' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedBasicAIEngineTab
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          hardwareInfo={hardwareInfo}
                          isActive={activeTab === 'basic_ai_engine'}
                          onConfigSaved={refreshWorkspaceData}
                          resolvedFields={resolvedEffectiveConfig?.fields}
                          hasBoundWorkflow={hasBoundWorkflow}
                          isGenerativeAiEnabled={runtimeSnapshot?.generativeAiEnabled}
                          onFixAction={handleDegradationFixAction}
                          onNavigateTab={tabId => handleTabChange(tabId)}
                          highlightedFieldKey={highlightedFieldKey}
                          highlightSeq={highlightSeq}
                        />
                      </Suspense>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('content_extraction') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-hidden',
                        activeTab !== 'content_extraction' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedContentExtractionTab
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          hardwareInfo={hardwareInfo}
                          isActive={activeTab === 'content_extraction'}
                          onConfigSaved={refreshWorkspaceData}
                          resolvedFields={resolvedEffectiveConfig?.fields}
                          hasBoundWorkflow={hasBoundWorkflow}
                          onFixAction={handleDegradationFixAction}
                          highlightedFieldKey={highlightedFieldKey}
                          highlightSeq={highlightSeq}
                        />
                      </Suspense>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('advanced_ai_prompts') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-y-auto',
                        activeTab !== 'advanced_ai_prompts' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedAdvancedAIPromptsSettings
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          resolvedFields={resolvedEffectiveConfig?.fields}
                          hasBoundWorkflow={hasBoundWorkflow}
                          isGenerativeAiEnabled={runtimeSnapshot?.generativeAiEnabled}
                          isActive={activeTab === 'advanced_ai_prompts'}
                          highlightedFieldKey={highlightedFieldKey}
                          highlightSeq={highlightSeq}
                          onConfigSaved={() => {
                            void refreshWorkspaceData()
                            void refreshRuntime()
                          }}
                          onFixAction={handleDegradationFixAction}
                        />
                      </Suspense>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('unit_recognition') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-y-auto',
                        activeTab !== 'unit_recognition' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedUnitRecognitionSettings
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          resolvedFields={resolvedEffectiveConfig?.fields}
                          hasBoundWorkflow={hasBoundWorkflow}
                          isGenerativeAiEnabled={runtimeSnapshot?.generativeAiEnabled}
                          isActive={activeTab === 'unit_recognition'}
                          highlightedFieldKey={highlightedFieldKey}
                          highlightSeq={highlightSeq}
                          onConfigSaved={() => {
                            void refreshWorkspaceData()
                            void refreshRuntime()
                          }}
                          onFixAction={handleDegradationFixAction}
                        />
                      </Suspense>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('ignore_rules') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-hidden',
                        activeTab !== 'ignore_rules' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedWorkspaceAdmissionRulesTab
                          ref={rulesTabRef}
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          hardwareInfo={hardwareInfo}
                          onConfigSaved={refreshWorkspaceData}
                          highlightedFieldKey={highlightedFieldKey}
                          highlightSeq={highlightSeq}
                          isActive={activeTab === 'ignore_rules'}
                        />
                      </Suspense>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('maintenance') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-hidden',
                        activeTab !== 'maintenance' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedWorkspaceMaintenanceTab
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          onRerunWizard={handleRunWizard}
                          onConfigSaved={refreshWorkspaceData}
                          highlightedFieldKey={highlightedFieldKey}
                          highlightSeq={highlightSeq}
                          isActive={activeTab === 'maintenance'}
                          onHighlightComplete={() => setHighlightedFieldKey(null)}
                        />
                      </Suspense>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('workspace_plugins') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-y-auto',
                        activeTab !== 'workspace_plugins' && 'hidden'
                      )}
                    >
                      <div className="p-4">
                        <Suspense fallback={<WorkspaceTabSkeleton />}>
                          <MemoizedWorkspacePluginsTab
                            key={activeWorkspace.id}
                            workspaceId={activeWorkspace.id!}
                            plugins={pluginsRecord}
                            hasBoundWorkflow={hasBoundWorkflow}
                            highlightedFieldKey={highlightedFieldKey}
                            highlightSeq={highlightSeq}
                            isActive={activeTab === 'workspace_plugins'}
                            onFixAction={(action, pluginId) =>
                              handleDegradationFixAction(action, pluginId)
                            }
                            onMutationSuccess={() => {
                              void refreshWorkspaceData()
                              void refreshRuntime()
                            }}
                            onMutationError={err => {
                              // 显式上报并向用户提示失败，严禁静默吞掉
                              console.warn('[WorkspaceSettingsDialog] 目录插件开关提交失败:', err)
                              toast.error(err || t('目录插件配置保存失败'))
                            }}
                          />
                        </Suspense>
                      </div>
                    </div>
                  )}

                  {effectiveVisitedTabs.has('pending_backfill') && (
                    <div
                      className={cn(
                        'flex-1 flex flex-col overflow-hidden',
                        activeTab !== 'pending_backfill' && 'hidden'
                      )}
                    >
                      <Suspense fallback={<WorkspaceTabSkeleton />}>
                        <MemoizedWorkspacePendingBackfillTab
                          key={activeWorkspace.id}
                          workspace={activeWorkspace}
                          isActive={activeTab === 'pending_backfill'}
                          initialSubTab={routeState.pendingBackfillSubTab}
                          onNavigateTab={tabId => handleTabChange(tabId)}
                        />
                      </Suspense>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>

        {/* 规则修改未保存：系统中美化的 React 确认对话框 */}
        <AlertDialog open={showUnsavedConfirmDialog} onOpenChange={setShowUnsavedConfirmDialog}>
          <AlertDialogContent
            data-testid="unsaved-admission-rules-dialog"
            className="border-2 border-border max-w-md bg-background dark:bg-card text-foreground rounded-2xl shadow-2xl"
          >
            <AlertDialogHeader>
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <AlertDialogTitle className="text-base font-bold text-foreground">
                  {t('文件准入与包含规则已修改')}
                </AlertDialogTitle>
              </div>
              <AlertDialogDescription asChild>
                <div className="text-xs text-muted-foreground pt-2 space-y-2 leading-relaxed">
                  <p className="font-semibold text-foreground text-sm">
                    {t('文件准入与包含规则已修改，是否保存？')}
                  </p>
                  <p>
                    {t(
                      '当前工作目录的文件准入与包含规则已发生变动，但尚未保存。若不保存，您刚才的所有修改都将丢失。'
                    )}
                  </p>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>

            <AlertDialogFooter className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isSavingOnConfirm}
                data-testid="unsaved-confirm-cancel-btn"
                onClick={handleConfirmCancel}
                className="text-xs"
              >
                {t('取消')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isSavingOnConfirm}
                data-testid="unsaved-confirm-discard-btn"
                onClick={handleConfirmDiscard}
                className="text-xs text-muted-foreground hover:text-destructive"
              >
                {t('不保存')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={isSavingOnConfirm}
                data-testid="unsaved-confirm-save-btn"
                onClick={handleConfirmSave}
                className="text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 flex items-center gap-1.5 shadow-sm"
              >
                {isSavingOnConfirm ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Save className="w-3.5 h-3.5" />
                )}
                <span>{isSavingOnConfirm ? t('正在保存...') : t('保存并继续')}</span>
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  )
}
