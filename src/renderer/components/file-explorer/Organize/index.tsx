import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../../ui/dialog'
import { MaterialIcon, cn } from '../../../lib/utils'
import React, { useRef, useMemo, useState, useCallback, useEffect } from 'react'
import { SettingsCategory, WorkspaceDirectory, parseWorkspaceConfig } from '@firefly/types'
import { isPathEqual } from '@firefly/shared'
import { useNavigate, useLocation } from 'react-router-dom'

import { Button } from '../../ui/button'
import { Checkbox } from '../../ui/checkbox'
import { DirectoryHeader } from '../DirectoryHeader'
import { EditStrategyDialog } from './components/EditStrategyDialog'
import { EmptyState } from '../../common/EmptyState'
import { FileList } from '../FileList'
import { FileExplorerLayout } from '../FileExplorerLayout'
import { CustomTreeView, CustomTreeViewHandle } from './components/CustomTreeView'
import { PersistentTooltip } from '../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../constants/onboarding-badges'
import { CardSizePopover } from '../../common/CardSizePopover'
import { MiniViewDisplaySettingsPopover } from '../../common/MiniViewDisplaySettingsPopover'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { toast } from '../../common/Toast'
import { useAnalyzedDirectoryStore } from '../../../stores/analyzed-directory-store'
import { useSearchStore } from '../../../stores/search-store'
import { PAGE_IDS } from '../../../constants/page-ids'
import { RestrictedFeatureOverlay } from '../../common/RestrictedFeatureOverlay'
import { PaymentFlowDialog } from '../../tier/PaymentFlowDialog'

import { useSettingsStore } from '../../../stores/settings-store'
import { useCreateWorkspaceDirectory } from '../../../hooks/useCreateWorkspaceDirectory'
import { useOrganizeState } from './hooks/useOrganizeState'
import { StageBreadcrumb } from './components/StageBreadcrumb'
import { OrganizeSidebar } from './components/OrganizeSidebar'
import { OrganizeLeftFilePane } from './components/OrganizeLeftFilePane'
import { RootModeSelectView } from './components/RootModeSelectView'
import { BatchRenameView } from './components/BatchRenameView'
import { BatchTagView } from './components/BatchTagView'
import { BatchDuplicateView } from './components/BatchDuplicateView'
import { ModeSelectView } from './components/ModeSelectView'
import {
  ExternalAiGuideView,
  type ExternalAiGuideViewHandle
} from './components/ExternalAiGuideView'
import type { ExternalAiWizardStep } from '../../common/ExternalAiWizardStepper'
import { SmartClusteringView, SmartClusteringViewHandle } from './components/SmartClusteringView'
import { IdentityBlueprintSelectView } from './components/IdentityBlueprintSelectView'
import { CandidatesView } from './components/CandidatesView'
import { StructureView } from './components/StructureView'
import { OrganizingView } from './components/OrganizingView'
import { DoneView } from './components/DoneView'
import { SplitPane } from '../../common/SplitPane'
import { OrganizeMode } from './types'
import { HintBanner } from '../../ui/hint-banner'
import { getDefaultGuidancePrompt } from './hooks/organize-state/guidance-prompt'
import { isUnclassifiedNodeName } from './utils/helpers'
import { pathsToDirectoryNodes, directoryTreeNodesToVirtualNodes } from './utils/treeFromPaths'

export const Organize: React.FC = () => {
  useVoerkaI18n(i18nScope)
  const navigate = useNavigate()
  const location = useLocation()
  const isSwitchingWorkspaceRef = useRef(false)
  // R-26：精确 selector 只订阅稳定 action，避免搜索 store 任何状态变化都重渲染整个 Organize 页面
  const setAnalyzedDirectoryKeyword = useSearchStore(s => s.setAnalyzedDirectoryKeyword)

  const config = useSettingsStore(s => s.config)

  const {
    currentWorkspaceDirectory,
    dimensionGroups,
    workspaceDirectories,
    loadWorkspaceDirectories,
    showDirectoryDropdown,
    setShowDirectoryDropdown,
    isWorkspaceActive,
    viewMode,
    setViewMode,
    stage,
    setStage,
    organizeMode,
    setOrganizeMode,
    incrementalVdId,
    initialDraftTree,
    handleSelectIncrementalVd,
    isLimitPredict,
    isLoadingFiles,
    toOrganizeFiles,
    candidates,
    isGeneratingCandidates,
    generateCandidates,
    selectedCandidate,
    setSelectedCandidate,
    draftTree,
    setDraftTree,
    draft,
    setDraft,
    progressInfo,
    isPaused,
    finalTree,
    displayTree,
    unmatchedCount,
    hasRescueFailed,
    currentVDir,
    virtualDirectories,
    options,
    setOptions,
    showBackConfirm,
    setShowBackConfirm,
    showGuidanceDialog,
    setShowGuidanceDialog,
    guidancePrompt,
    setGuidancePrompt,
    resetGuidancePrompt,
    showEditStrategy,
    setShowEditStrategy,
    showStartDropdown,
    setShowStartDropdown,
    showSaveDropdown,
    setShowSaveDropdown,
    isRegenerate,
    isRegenerateFree,
    showRegenerateFirecoreConfirm,
    setShowRegenerateFirecoreConfirm,
    isGeneratingTree,
    handleModeSelect,
    handleSwitchToExternalAi,
    handleGuideGeneration,
    handleSelectCandidate,
    handleCustomSubmit,
    handleStartOrganize,
    handlePause,
    handleResume,
    handleEnd,
    handleReorganizeFromOrganizing,
    handleSave,
    handleRegenerateSaveAfterFirecoreConfirm,
    handleReorganize,
    canGoBack,
    handleBack,
    canForward,
    handleForward,
    handleBackConfirm,
    handleRescue,
    isAutoRescuing,
    isRescuing,
    handleAutoRescue,
    handleStopRescue,
    handleUndoLastRescue,
    handleApplySuggestedDir,
    initialVDirInfo,
    fetchProfile,
    computed_limits,
    handleDeleteTreeNode,
    deleteConfirmNodeKey,
    deleteConfirmNodeName,
    cancelDeleteTreeNode,
    confirmDeleteTreeNode,
    handleRenameTreeNode,
    handleAddSubdirTreeNode,
    handleMoveNodeOrFile,
    handleSelectDraftVDir,
    handleDeleteDraftVDir,
    resetOrganizeState,
    loadVirtualDirectories,
    highFrequencyTags,

    // 批量预处理工作台操作
    executeBatchRename,
    isExecutingRename,
    saveBatchTags,
    isSavingTags,
    deleteTagGlobally,
    trashDuplicateFiles,
    isTrashingDuplicates,
    loadFilesToOrganize,

    // 容量守卫与门禁穿透
    organizeCapacityLimit,
    isCapacityExceeded,
    capacityExceededCount,
    showCapacityLimitDialog,
    setShowCapacityLimitDialog,
    handleGoToAnalyzedPage,
    handleLimitToFirst3000Files,
    handleBypassLimitAndOrganizeAll,
    handleAttemptEnterModeSelect,
    bypassCapacityLimit,
    organizeFileLimitOverride,
    rawToOrganizeCount
  } = useOrganizeState()

  const { createWorkspaceDirectory } = useCreateWorkspaceDirectory({
    navigate,
    onDirectoriesLoaded: async () => {
      await loadWorkspaceDirectories()
    }
  })

  const handleSidebarSelectStage = useCallback(
    (targetStage: any) => {
      if (targetStage === 'mode-select') {
        handleAttemptEnterModeSelect('mode-select')
      } else {
        setStage(targetStage)
      }
    },
    [handleAttemptEnterModeSelect, setStage]
  )

  const isStandaloneStage = stage === 'batch-rename' || stage === 'batch-duplicate'
  const isMainOrganizeStage =
    stage !== 'root-mode-select' &&
    stage !== 'batch-rename' &&
    stage !== 'batch-tag' &&
    stage !== 'batch-duplicate'

  const [inspectedFile, setInspectedFile] = useState<any | null>(null)
  const [duplicateSelectedCount, setDuplicateSelectedCount] = useState<number>(0)
  const [isDuplicateProcessing, setIsDuplicateProcessing] = useState<boolean>(false)
  // 容量超限横幅的本次关闭状态（仅内存，不持久化：下次超限仍需提醒）
  const [isCapacityBannerHidden, setIsCapacityBannerHidden] = useState<boolean>(false)

  // 智能聚类「保存为虚拟目录」主操作按钮已统一迁至面包屑栏右侧：
  // 动作经 ref 句柄命令式触发（保留视图内提示词优先/默认名兜底与防重复保存逻辑），
  // 可用态/保存中态由视图经 onSaveStateChange 上报后同步按钮禁用与文案
  const smartClusteringRef = useRef<SmartClusteringViewHandle>(null)
  const toOrganizeFileIds = useMemo(() => toOrganizeFiles.map(f => f.id), [toOrganizeFiles])
  const [smartClusterSaveState, setSmartClusterSaveState] = useState<{
    canSave: boolean
    isSaving: boolean
  }>({ canSave: false, isSaving: false })

  // 自定义目录树（含外部 AI 导入）「下一步：微调目录结构」主操作按钮已统一迁至面包屑栏右侧：
  // 动作经 ref 句柄命令式触发（保留视图内命名提取/草稿保存逻辑），
  // 可用态由视图经 onCanSubmitChange 上报后同步按钮禁用
  const customTreeRef = useRef<CustomTreeViewHandle>(null)
  const externalAiGuideRef = useRef<ExternalAiGuideViewHandle>(null)
  const [customTreeCanSubmit, setCustomTreeCanSubmit] = useState<boolean>(false)
  const [externalAiStep, setExternalAiStep] = useState<ExternalAiWizardStep>(1)
  const [externalAiPromptReady, setExternalAiPromptReady] = useState<boolean>(false)
  const [externalAiKnownPrompts, setExternalAiKnownPrompts] = useState<string[]>([])
  const [externalAiStep2HighlightSeq, setExternalAiStep2HighlightSeq] = useState(0)

  const handleClearInspectedFile = useCallback(() => {
    setInspectedFile(null)
  }, [])

  // 切换工作区目录时自动清理预览选中态，避免残留上一工作区的旧文件预览
  useEffect(() => {
    setInspectedFile(null)
    setExternalAiStep(1)
    setExternalAiPromptReady(false)
    setExternalAiKnownPrompts([])
    setExternalAiStep2HighlightSeq(0)
  }, [currentWorkspaceDirectory?.id, currentWorkspaceDirectory?.path])

  // 离开外部 AI 引导阶段时复位到第 1 步并清理高亮序号，确保下次进入从头开始且不误触发残留高亮
  useEffect(() => {
    if (stage !== 'external-ai') {
      setExternalAiStep(1)
      setExternalAiStep2HighlightSeq(0)
    }
  }, [stage])

  const handleExternalAiPromptChange = useCallback((prompt: string) => {
    if (!prompt) return
    setExternalAiKnownPrompts(prev => (prev.includes(prompt) ? prev : [...prev, prompt]))
  }, [])

  const handleExternalAiPastedPromptDetected = useCallback(() => {
    setExternalAiStep(2)
    setExternalAiStep2HighlightSeq(seq => seq + 1)
    setStage('external-ai')
  }, [])

  const handleExternalAiStep2HighlightComplete = useCallback((completedSeq: number) => {
    setExternalAiStep2HighlightSeq(prev => (prev === completedSeq ? 0 : prev))
  }, [])

  const isReadOnly = stage === 'organizing' || stage === 'done'

  const dropdownRef = useRef<HTMLDivElement>(null!)
  const startDropdownRef = useRef<HTMLDivElement>(null!)
  const saveDropdownRef = useRef<HTMLDivElement>(null!)

  const isSavedVDirOrganize =
    organizeMode === 'incremental-organize' ||
    (Boolean(currentVDir?.id) &&
      currentVDir?.source !== 'draft' &&
      organizeMode !== 'fast-organize' &&
      organizeMode !== 'fine-organize')

  // 仅检查入场基线树（initialDraftTree）中是否存在前次已归类文件，与 use-organize-files.ts 实际过滤逻辑同源；
  // 严禁读取 finalTree/draftTree，否则全新整理自动保存草稿并完成归类后会误判为「已过滤前次已整理文件」。
  const hasPreviousClassifiedInInitialTree = useMemo(() => {
    if (!Array.isArray(initialDraftTree) || initialDraftTree.length === 0) return false

    const checkNode = (nodes: any[]): boolean => {
      for (const node of nodes) {
        const isUnclass = isUnclassifiedNodeName(node.name)
        if (
          !isUnclass &&
          ((node.files && node.files.length > 0) || (node.fileCount && node.fileCount > 0))
        ) {
          return true
        }
        if (node.subdirectories && node.subdirectories.length > 0) {
          if (checkNode(node.subdirectories)) return true
        }
      }
      return false
    }
    return checkNode(initialDraftTree)
  }, [initialDraftTree])

  const showFilteredBadge = Boolean(
    (incrementalVdId || (currentVDir && currentVDir.id > 0)) && hasPreviousClassifiedInInitialTree
  )

  const handleSaveSmartClusteringVDir = useCallback(
    async (
      name: string,
      tree: any[],
      options?: { autoRouteEnabled?: boolean; intentConfig?: Record<string, unknown> | null }
    ) => {
      const wsId = currentWorkspaceDirectory?.id
      if (!wsId) {
        toast.error(t('缺少工作区信息，无法保存'))
        return
      }
      try {
        const vd = await window.electronAPI!.virtualDirectory.saveFromPlan(wsId, name, {
          summary: t('智能聚类生成'),
          directories: tree,
          autoRouteEnabled: Boolean(options?.autoRouteEnabled),
          intentConfig: options?.intentConfig ?? null
        } as any)
        window.dispatchEvent(new CustomEvent('vdir:updated', { detail: { vdirId: vd?.id } }))
        toast.success(t('已保存虚拟目录：{name}', { name: vd?.name || name }))
        await loadVirtualDirectories()
        resetOrganizeState()
        if (vd?.id) {
          navigate(`/virtual-directory?id=${vd.id}`)
        }
      } catch (err: any) {
        toast.error(t('保存虚拟目录失败：') + (err?.message || ''))
      }
    },
    [currentWorkspaceDirectory?.id, loadVirtualDirectories, resetOrganizeState, navigate]
  )

  const [workflows, setWorkflows] = useState<any[]>([])
  // 记录已尝试补拉的工作流 ID，避免某 ID 确实不存在于 local_workflows 时无限重试
  const retriedWorkflowIdRef = useRef<string | null>(null)

  const fetchLocalWorkflows = useCallback(async (isCancelled?: () => boolean) => {
    try {
      const res: any = await window.electronAPI?.getLocalWorkflows?.()
      if (!isCancelled?.() && res?.success && Array.isArray(res.data) && res.data.length > 0) {
        setWorkflows(res.data)
      }
    } catch (err: unknown) {
      // 禁止静默降级：IPC 通道缺失或主进程异常显式打印日志
      console.warn('[Organize] 获取本地工作流列表失败:', err)
    }
  }, [])

  useEffect(() => {
    let isMounted = true
    void fetchLocalWorkflows(() => !isMounted)
    return () => {
      isMounted = false
    }
  }, [fetchLocalWorkflows])

  // 优先匹配 workspaceDirectories 中最新的目录实体，避免绑定/切换工作流后同路径下
  // useAnalyzedDirectoryStore.currentWorkspaceDirectory 未刷新导致的旧快照残留
  const activeWorkspaceDir = useMemo(() => {
    if (!currentWorkspaceDirectory) return null
    const matched = workspaceDirectories.find(
      (d: WorkspaceDirectory) =>
        (currentWorkspaceDirectory.id != null && d.id === currentWorkspaceDirectory.id) ||
        (Boolean(d.path) &&
          Boolean(currentWorkspaceDirectory.path) &&
          isPathEqual(d.path, currentWorkspaceDirectory.path))
    )
    return matched || currentWorkspaceDirectory
  }, [currentWorkspaceDirectory, workspaceDirectories])

  // 权威解析当前工作目录绑定的工作流 ID：优先读取 bound_workflow_id 列，兜底读取 workspace_config.workflowId
  const boundWorkflowId = useMemo(() => {
    if (!activeWorkspaceDir) return null
    const fromColumn = activeWorkspaceDir.bound_workflow_id?.trim()
    if (fromColumn) return fromColumn
    const parsedConfig = parseWorkspaceConfig(activeWorkspaceDir.workspace_config)
    if (parsedConfig.status === 'ready') {
      const fromConfig = parsedConfig.workflowId?.trim()
      if (fromConfig) return fromConfig
    }
    return null
  }, [activeWorkspaceDir])

  // 若已绑定工作流 ID 但当前缓存列表中未命中（例如页面挂载早于工作流种子入库或后续新增自定义工作流），补拉一次
  useEffect(() => {
    if (!boundWorkflowId) {
      retriedWorkflowIdRef.current = null
      return
    }
    if (workflows.some((w: any) => w.id === boundWorkflowId)) {
      return
    }
    if (retriedWorkflowIdRef.current === boundWorkflowId) {
      return
    }
    retriedWorkflowIdRef.current = boundWorkflowId
    let isMounted = true
    void fetchLocalWorkflows(() => !isMounted)
    return () => {
      isMounted = false
    }
  }, [boundWorkflowId, workflows, fetchLocalWorkflows])

  // 解析当前工作目录绑定的工作流实体
  const boundWorkflow = useMemo(() => {
    if (!boundWorkflowId) return null
    return workflows.find((w: any) => w.id === boundWorkflowId) || null
  }, [boundWorkflowId, workflows])

  const handleSelectWorkflowPreset = useCallback(() => {
    if (!boundWorkflow) return

    let rawTree: any[] = []
    if (boundWorkflow.preset_directory_tree) {
      try {
        const parsed =
          typeof boundWorkflow.preset_directory_tree === 'string'
            ? JSON.parse(boundWorkflow.preset_directory_tree)
            : boundWorkflow.preset_directory_tree
        if (Array.isArray(parsed)) {
          rawTree = parsed
        }
      } catch (e) {
        console.warn('[Organize] 解析工作流预置目录树失败:', e)
      }
    } else if (Array.isArray(boundWorkflow.presetDirectoryTree)) {
      rawTree = boundWorkflow.presetDirectoryTree
    }

    const convertedTree = directoryTreeNodesToVirtualNodes(rawTree)
    const workflowName = boundWorkflow.name || t('已绑定工作流')
    const vdirName = t('{name} 整理', { name: workflowName })

    setDraft({
      name: vdirName,
      strategy: '',
      source: 'workflow-preset',
      perspective: workflowName,
      rationale: boundWorkflow.summary || t('基于当前工作目录绑定的专属工作流预置目录大纲')
    })
    setOrganizeMode('workflow-preset')
    setDraftTree(convertedTree)
    setStage('structure')
  }, [boundWorkflow, setDraft, setOrganizeMode, setDraftTree, setStage])

  const handleOrganizeModeSelect = useCallback(
    (mode: OrganizeMode) => {
      if (mode === 'workflow-preset') {
        handleSelectWorkflowPreset()
        return
      }
      handleModeSelect(mode)
    },
    [handleModeSelect, handleSelectWorkflowPreset]
  )

  const handleSelectIdentityStructure = useCallback(
    (structure: {
      templateId: string
      name: string
      paths: string[]
      rationale: string
      identities: string[]
    }) => {
      const tree = pathsToDirectoryNodes(structure.paths)
      const vdirName =
        structure.identities.length > 0
          ? t('{names} 整理', { names: structure.identities.join(' + ') })
          : t('{name} 整理', { name: structure.name })

      setDraft({
        name: vdirName,
        strategy: '',
        source: 'identity-blueprint',
        perspective: structure.identities.join(', '),
        rationale: structure.rationale
      })
      setOrganizeMode('identity-blueprint')
      setDraftTree(tree)
      setStage('structure')
    },
    [setDraft, setOrganizeMode, setDraftTree, setStage]
  )

  return (
    <>
      <div className="flex flex-col h-full bg-background">
        <DirectoryHeader
          workspaceDirectories={workspaceDirectories}
          currentWorkspaceDirectory={currentWorkspaceDirectory}
          showDirectoryDropdown={showDirectoryDropdown}
          isRealDirectory={false}
          onToggleDirectoryDropdown={forceState =>
            setShowDirectoryDropdown(forceState !== undefined ? forceState : !showDirectoryDropdown)
          }
          onSelectWorkspaceDirectory={async dir => {
            if (isSwitchingWorkspaceRef.current) return
            isSwitchingWorkspaceRef.current = true
            setShowDirectoryDropdown(false)
            try {
              if (typeof window.electronAPI?.setCurrentWorkspaceDirectory !== 'function') {
                throw new Error(t('设置当前工作目录失败'))
              }
              await window.electronAPI.setCurrentWorkspaceDirectory(dir.path)
              const store = useAnalyzedDirectoryStore.getState()
              store.setCurrentWorkspaceDirectory(dir)
            } catch (e: unknown) {
              const message = e instanceof Error ? e.message : ''
              toast.error(message || t('设置当前工作目录失败'))
            } finally {
              isSwitchingWorkspaceRef.current = false
            }
          }}
          onAddWorkspaceDirectory={createWorkspaceDirectory}
          dropdownRef={dropdownRef}
          onSearch={kw => {
            setAnalyzedDirectoryKeyword(kw)
          }}
        />

        <div className="flex items-center justify-between px-4 py-2 bg-[var(--surface-toolbar)] border-b border-[var(--surface-band-border)] surface-elev-1 dark:shadow-none gap-2 flex-nowrap min-w-0 overflow-hidden min-h-12">
          <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
            <div className="flex items-center -space-x-px shrink-0">
              <PersistentTooltip
                mode="badge"
                id={ONBOARDING_BADGES.ORGANIZE_MODE_SELECT_BACK.id}
                step={ONBOARDING_BADGES.ORGANIZE_MODE_SELECT_BACK.step}
                badgeText={ONBOARDING_BADGES.ORGANIZE_MODE_SELECT_BACK.badgeText}
                position={ONBOARDING_BADGES.ORGANIZE_MODE_SELECT_BACK.position}
                triggerClassName="shrink-0"
                visible={stage === 'mode-select' && canGoBack}
              >
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleBack}
                  disabled={!canGoBack}
                  className={cn(
                    'rounded-r-none gap-0.5 h-6 px-1.5 text-xs shrink-0',
                    canGoBack
                      ? 'text-foreground border-primary/30 hover:bg-primary/10 hover:text-primary'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                  title={t('返回')}
                >
                  <MaterialIcon icon="arrow_back" className="text-xs shrink-0" />
                  <span className="truncate">{t('返回')}</span>
                </Button>
              </PersistentTooltip>
              <Button
                variant="outline"
                size="sm"
                onClick={handleForward}
                disabled={!canForward}
                className="rounded-l-none gap-0.5 text-muted-foreground hover:text-foreground h-6 px-1.5 text-xs shrink-0"
                title={t('前进')}
              >
                <span className="truncate">{t('前进')}</span>
                <MaterialIcon icon="arrow_forward" className="text-xs shrink-0" />
              </Button>
            </div>
            <div className="w-px h-3.5 bg-border/50 shrink-0" />
            <StageBreadcrumb
              stage={stage}
              onSelectStage={setStage}
              hasCandidates={candidates?.length > 0}
              hasStructure={
                displayTree?.length > 0 || draftTree?.length > 0 || finalTree?.length > 0
              }
              hasDone={finalTree?.length > 0}
            />
          </div>

          <div className="flex items-center gap-2 shrink-0 min-w-0 overflow-hidden justify-end">
            {stage === 'batch-rename' && (
              <Button
                data-testid="batch-rename-execute-btn"
                size="sm"
                onClick={() => {
                  const btn = document.getElementById('btn-execute-rename-trigger')
                  if (btn) btn.click()
                }}
                disabled={isExecutingRename}
                className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
              >
                <MaterialIcon
                  icon={isExecutingRename ? 'sync' : 'check'}
                  className={cn('text-sm', isExecutingRename && 'animate-spin')}
                />
                <span>{isExecutingRename ? t('正在更名...') : t('执行批量更改智能文件名')}</span>
              </Button>
            )}

            {stage === 'batch-tag' && (
              <Button
                data-testid="batch-tag-save-btn"
                size="sm"
                onClick={() => {
                  const btn = document.getElementById('btn-save-tags-trigger')
                  if (btn) btn.click()
                }}
                disabled={isSavingTags}
                className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
              >
                <MaterialIcon
                  icon={isSavingTags ? 'sync' : 'save'}
                  className={cn('text-sm', isSavingTags && 'animate-spin')}
                />
                <span>{isSavingTags ? t('正在保存...') : t('保存打标')}</span>
              </Button>
            )}

            {stage === 'batch-duplicate' && (
              <>
                <span
                  className="text-xs text-emerald-600 dark:text-emerald-400 font-medium px-2.5 py-1 bg-emerald-500/10 border border-emerald-500/20 rounded-md select-none shrink-0 truncate flex items-center gap-1"
                  title={t('删除文件将安全移入系统回收站，随时可还原')}
                >
                  <MaterialIcon icon="verified_user" className="text-sm" />
                  {t('回收站安全保护，支持随时还原')}
                </span>
                <Button
                  data-testid="batch-duplicate-trash-btn"
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    const btn = document.getElementById('btn-trash-duplicates-trigger')
                    if (btn) btn.click()
                  }}
                  disabled={
                    isTrashingDuplicates || isDuplicateProcessing || duplicateSelectedCount === 0
                  }
                  className="text-xs gap-1.5 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
                >
                  <MaterialIcon
                    icon={isTrashingDuplicates || isDuplicateProcessing ? 'sync' : 'auto_fix_high'}
                    className={cn(
                      'text-sm',
                      (isTrashingDuplicates || isDuplicateProcessing) && 'animate-spin'
                    )}
                  />
                  <span>
                    {isTrashingDuplicates || isDuplicateProcessing
                      ? t('正在批量处理...')
                      : duplicateSelectedCount > 0
                        ? t('批量处理全部勾选 ({count})', { count: duplicateSelectedCount })
                        : t('批量处理全部勾选')}
                  </span>
                </Button>
              </>
            )}

            {stage === 'smart-clustering' && (
              <PersistentTooltip
                mode="badge"
                id={ONBOARDING_BADGES.SMART_CLUSTER_SAVE_VDIR.id}
                step={ONBOARDING_BADGES.SMART_CLUSTER_SAVE_VDIR.step}
                position={ONBOARDING_BADGES.SMART_CLUSTER_SAVE_VDIR.position}
                triggerClassName="shrink-0"
                visible={smartClusterSaveState.canSave}
              >
                <Button
                  size="sm"
                  onClick={() => smartClusteringRef.current?.save()}
                  disabled={!smartClusterSaveState.canSave}
                  className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
                  title={t('保存为虚拟目录')}
                >
                  <MaterialIcon
                    icon={smartClusterSaveState.isSaving ? 'sync' : 'bookmark_add'}
                    className={cn(
                      'text-sm shrink-0',
                      smartClusterSaveState.isSaving && 'animate-spin'
                    )}
                  />
                  <span className="truncate">
                    {smartClusterSaveState.isSaving ? t('正在保存...') : t('保存为虚拟目录')}
                  </span>
                </Button>
              </PersistentTooltip>
            )}

            {stage === 'candidates' && organizeMode === 'fine-organize' && (
              <>
                <PersistentTooltip
                  id="organize_regenerate_hint"
                  content={t('不满意可以重新生成整理方案')}
                  position="bottom"
                  delay={1000}
                >
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={generateCandidates}
                    disabled={isGeneratingCandidates}
                    className="text-xs gap-1 h-8 shrink-0"
                    title={isGeneratingCandidates ? t('正在生成...') : t('重新生成')}
                  >
                    <MaterialIcon
                      icon="refresh"
                      className={cn('text-sm shrink-0', isGeneratingCandidates && 'animate-spin')}
                    />
                    <span className="truncate">
                      {isGeneratingCandidates ? t('正在生成...') : t('重新生成')}
                    </span>
                  </Button>
                </PersistentTooltip>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShowGuidanceDialog(true)}
                  disabled={isGeneratingCandidates}
                  className="text-xs gap-1 h-8 shrink-0"
                  title={t('指导方案生成')}
                >
                  <MaterialIcon icon="tips_and_updates" className="text-sm shrink-0" />
                  <span className="truncate">{t('指导方案生成')}</span>
                </Button>
              </>
            )}

            {stage === 'external-ai' && (
              <div className="flex items-center gap-2 shrink-0">
                {externalAiStep === 1 && (
                  <PersistentTooltip
                    mode="badge"
                    id={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_COPY_PROMPT.id}
                    step={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_COPY_PROMPT.step}
                    position={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_COPY_PROMPT.position}
                    triggerClassName="shrink-0"
                    visible={externalAiPromptReady}
                  >
                    <Button
                      size="sm"
                      onClick={() => externalAiGuideRef.current?.copyPromptAndNext()}
                      disabled={!externalAiPromptReady}
                      data-testid="organize-external-ai-copy-btn"
                      className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
                      title={t('复制提示词并下一步')}
                    >
                      <MaterialIcon icon="content_copy" className="text-sm shrink-0" />
                      <span className="truncate">{t('复制提示词并下一步')}</span>
                    </Button>
                  </PersistentTooltip>
                )}

                {externalAiStep === 2 && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setExternalAiStep(1)}
                      className="text-xs gap-1 h-8 shrink-0"
                      title={t('上一步')}
                    >
                      <MaterialIcon icon="arrow_back" className="text-sm shrink-0" />
                      <span className="truncate">{t('上一步')}</span>
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setExternalAiStep(3)}
                      className="text-xs gap-1 h-8 shrink-0"
                      title={t('已打开，下一步')}
                    >
                      <span className="truncate">{t('已打开，下一步')}</span>
                      <MaterialIcon icon="arrow_forward" className="text-sm shrink-0" />
                    </Button>
                  </>
                )}

                {externalAiStep === 3 && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setExternalAiStep(2)}
                      className="text-xs gap-1 h-8 shrink-0"
                      title={t('上一步')}
                    >
                      <MaterialIcon icon="arrow_back" className="text-sm shrink-0" />
                      <span className="truncate">{t('上一步')}</span>
                    </Button>
                    <PersistentTooltip
                      mode="badge"
                      id={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_GOT_REPLY.id}
                      step={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_GOT_REPLY.step}
                      position={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_GOT_REPLY.position}
                      triggerClassName="shrink-0"
                    >
                      <Button
                        size="sm"
                        onClick={() => setExternalAiStep(4)}
                        data-testid="organize-external-ai-got-reply-btn"
                        className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
                        title={t('我已获得外部AI回复的结果')}
                      >
                        <MaterialIcon icon="check_circle" className="text-sm shrink-0" />
                        <span className="truncate">{t('我已获得外部AI回复的结果')}</span>
                      </Button>
                    </PersistentTooltip>
                  </>
                )}

                {externalAiStep === 4 && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setExternalAiStep(3)}
                      className="text-xs gap-1 h-8 shrink-0"
                      title={t('上一步')}
                    >
                      <MaterialIcon icon="arrow_back" className="text-sm shrink-0" />
                      <span className="truncate">{t('上一步')}</span>
                    </Button>
                    <PersistentTooltip
                      mode="badge"
                      id={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_SUBMIT_TREE.id}
                      step={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_SUBMIT_TREE.step}
                      position={ONBOARDING_BADGES.ORGANIZE_EXTERNAL_AI_SUBMIT_TREE.position}
                      triggerClassName="shrink-0"
                      visible={customTreeCanSubmit}
                    >
                      <Button
                        size="sm"
                        onClick={() => externalAiGuideRef.current?.submitTree()}
                        disabled={!customTreeCanSubmit}
                        data-testid="organize-external-ai-submit-btn"
                        className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
                        title={t('下一步：微调目录结构')}
                      >
                        <MaterialIcon icon="arrow_forward" className="text-sm shrink-0" />
                        <span className="truncate">{t('下一步：微调目录结构')}</span>
                      </Button>
                    </PersistentTooltip>
                  </>
                )}
              </div>
            )}

            {stage === 'custom-tree' && (
              <Button
                size="sm"
                onClick={() => customTreeRef.current?.submit()}
                disabled={!customTreeCanSubmit}
                className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
                title={t('下一步：微调目录结构')}
              >
                <MaterialIcon icon="arrow_forward" className="text-sm shrink-0" />
                <span className="truncate">{t('下一步：微调目录结构')}</span>
              </Button>
            )}

            {stage === 'structure' && (
              <div className="flex items-center gap-3 shrink-0 min-w-0">
                <span
                  className="text-xs text-muted-foreground font-medium px-2.5 py-1 bg-muted/30 rounded-md select-none shrink-0 truncate"
                  title={isSavedVDirOrganize ? t('本页面自动保存') : t('本页面自动保存草稿')}
                >
                  {isSavedVDirOrganize ? t('本页面自动保存') : t('本页面自动保存草稿')}
                </span>
                <PersistentTooltip
                  mode="badge"
                  id={ONBOARDING_BADGES.ORGANIZE_STRUCTURE_START_ORGANIZE.id}
                  step={ONBOARDING_BADGES.ORGANIZE_STRUCTURE_START_ORGANIZE.step}
                  position={ONBOARDING_BADGES.ORGANIZE_STRUCTURE_START_ORGANIZE.position}
                  triggerClassName="shrink-0"
                >
                  <Button
                    size="sm"
                    onClick={handleStartOrganize}
                    className="rounded-xl text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 transition-all hover:scale-[1.01] active:scale-[0.98] h-8 shrink-0"
                    title={t('开始整理')}
                  >
                    <MaterialIcon icon="play_circle" className="text-sm shrink-0" />
                    <span className="truncate">{t('开始整理')}</span>
                  </Button>
                </PersistentTooltip>
              </div>
            )}

            {stage === 'organizing' && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={isPaused ? handleResume : handlePause}
                  className={cn(
                    'rounded-xl text-xs gap-1 transition-all shrink-0',
                    isPaused
                      ? 'border-green-500/30 dark:border-green-500/40 text-green-600 dark:text-green-400 hover:bg-green-50 dark:hover:bg-green-950/20'
                      : ''
                  )}
                  title={isPaused ? t('恢复') : t('暂停')}
                >
                  <MaterialIcon
                    icon={isPaused ? 'play_arrow' : 'pause'}
                    className="text-sm shrink-0"
                  />
                  <span className="truncate">{isPaused ? t('恢复') : t('暂停')}</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleReorganizeFromOrganizing}
                  className="rounded-xl text-xs gap-1 shrink-0"
                  title={t('重新整理')}
                >
                  <MaterialIcon icon="refresh" className="text-sm shrink-0" />
                  <span className="truncate">{t('重新整理')}</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleEnd}
                  className="rounded-xl text-xs gap-1 border-destructive/40 text-destructive hover:bg-destructive/5 shrink-0"
                  title={t('结束')}
                >
                  <MaterialIcon icon="stop" className="text-sm shrink-0" />
                  <span className="truncate">{t('结束')}</span>
                </Button>
              </>
            )}

            {stage === 'done' && (
              <>
                {isSavedVDirOrganize ? (
                  <Button
                    variant="link"
                    size="sm"
                    onClick={() => {
                      const targetId = currentVDir?.id || incrementalVdId
                      if (targetId) {
                        navigate(`/virtual-directory?id=${targetId}`)
                      } else {
                        navigate('/virtual-directory')
                      }
                    }}
                    className="text-xs shrink-0"
                    title={t('本页面自动保存，你可随时切换虚拟目录页面查看结果')}
                  >
                    <span className="truncate">
                      {t('本页面自动保存，你可随时切换虚拟目录页面查看结果')}
                    </span>
                  </Button>
                ) : (
                  <span
                    className="text-xs text-muted-foreground font-medium px-2 py-1 bg-muted/30 rounded-md select-none shrink-0 truncate"
                    title={t('本页面自动保存草稿')}
                  >
                    {t('本页面自动保存草稿')}
                  </span>
                )}
              </>
            )}

            {stage === 'done' && !isSavedVDirOrganize && (
              <PersistentTooltip
                mode="badge"
                id={ONBOARDING_BADGES.ORGANIZE_DONE_SAVE_VDIR.id}
                step={ONBOARDING_BADGES.ORGANIZE_DONE_SAVE_VDIR.step}
                position={ONBOARDING_BADGES.ORGANIZE_DONE_SAVE_VDIR.position}
                triggerClassName="shrink min-w-0 max-w-[180px] sm:max-w-[220px]"
              >
                <Button
                  size="sm"
                  onClick={handleSave}
                  className="group relative overflow-hidden rounded-md text-xs gap-1.5 bg-primary hover:bg-primary/95 text-primary-foreground font-bold px-6 py-2 transition-all duration-300 w-full min-w-0"
                  title={t('保存虚拟目录，支持后续继续整理和增量整理')}
                >
                  {/* 划过光线动画层 */}
                  <span className="btn-shimmer-effect" />
                  <MaterialIcon icon="save" className="text-sm relative z-10 shrink-0" />
                  <span className="relative z-10 truncate">{t('保存虚拟目录')}</span>
                </Button>
              </PersistentTooltip>
            )}
          </div>
        </div>

        {/* 旧版 3,000 容量超限阻断横幅已撤除，改由 ModeSelectView 在 >10,000 时展示温和可关闭提示条 */}

        <div className="flex-1 flex overflow-hidden relative">
          {/* 左侧常驻批量功能导航侧边栏 */}
          <OrganizeSidebar currentStage={stage} onSelectStage={handleSidebarSelectStage} />

          {isStandaloneStage && (
            <div className="flex-1 flex flex-col overflow-hidden bg-background">
              {stage === 'batch-rename' && (
                <BatchRenameView
                  files={toOrganizeFiles}
                  dimensionGroups={dimensionGroups}
                  onExecuteRename={executeBatchRename}
                  isExecuting={isExecutingRename}
                />
              )}
              {stage === 'batch-duplicate' && (
                <BatchDuplicateView
                  files={toOrganizeFiles}
                  workspaceDirectoryPath={currentWorkspaceDirectory?.path || ''}
                  onExecuteTrash={trashDuplicateFiles}
                  isTrashing={isTrashingDuplicates}
                  onSelectedCountChange={setDuplicateSelectedCount}
                  onProcessingStateChange={setIsDuplicateProcessing}
                  onFilesChanged={loadFilesToOrganize}
                />
              )}
            </div>
          )}
          <SplitPane
            direction="horizontal"
            storageKey="organize-main"
            className={cn('flex-1', isStandaloneStage && 'hidden')}
            sections={[
              {
                id: 'file-list',
                type: 'flex' as const,
                defaultSize: 1,
                minSize: 150,
                content: (
                  <OrganizeLeftFilePane
                    files={toOrganizeFiles}
                    inspectedFile={inspectedFile}
                    onInspectedFileChange={setInspectedFile}
                    viewMode={viewMode}
                    onViewModeChange={setViewMode}
                    showFilteredBadge={showFilteredBadge}
                    enableFirstFileGuideBadge={stage === 'batch-tag'}
                    isPreviewSuspended={isStandaloneStage}
                  />
                )
              },
              {
                id: 'main-content',
                type: 'flex' as const,
                defaultSize: 2,
                minSize: 200,
                content: (
                  <div className="h-full overflow-hidden flex flex-col">
                    {isStandaloneStage ? null : toOrganizeFiles.length === 0 &&
                      stage === 'mode-select' &&
                      !isSavedVDirOrganize &&
                      !incrementalVdId &&
                      !currentVDir?.id &&
                      displayTree.length === 0 &&
                      virtualDirectories.length === 0 ? (
                      <EmptyState
                        icon="folder_off"
                        title={t('暂无待整理文件')}
                        description={t('请先前往真实目录选择文件进行分析')}
                      >
                        <Button
                          variant="outline"
                          className="rounded-xl mt-2 font-bold shadow-xs"
                          onClick={() => navigate('/real-directory')}
                        >
                          <MaterialIcon icon="folder_open" className="mr-2 text-sm" />
                          {t('返回真实目录')}
                        </Button>
                      </EmptyState>
                    ) : (
                      <>
                        {stage === 'root-mode-select' && (
                          <RootModeSelectView
                            onSelectStage={handleAttemptEnterModeSelect}
                            totalFilesCount={rawToOrganizeCount}
                          />
                        )}

                        {stage === 'batch-tag' && (
                          <BatchTagView
                            files={toOrganizeFiles}
                            dimensionGroups={dimensionGroups}
                            onSaveTags={saveBatchTags}
                            onDeleteTagGlobally={deleteTagGlobally}
                            isSaving={isSavingTags}
                            inspectedFile={inspectedFile}
                            onClearInspectedFile={handleClearInspectedFile}
                          />
                        )}

                        {stage === 'mode-select' && (
                          <ModeSelectView
                            organizeMode={organizeMode}
                            onSelectMode={handleOrganizeModeSelect}
                            hasVirtualDirectories={virtualDirectories.length > 0}
                            virtualDirectories={virtualDirectories}
                            boundWorkflow={boundWorkflow}
                            onSelectIncrementalVd={handleSelectIncrementalVd}
                            onSelectDraftVDir={handleSelectDraftVDir}
                            onDeleteDraftVDir={handleDeleteDraftVDir}
                            totalFileCount={rawToOrganizeCount}
                            hintThreshold={organizeCapacityLimit}
                            onGoToFilterFiles={handleGoToAnalyzedPage}
                          />
                        )}

                        {stage === 'smart-clustering' && (
                          <SmartClusteringView
                            ref={smartClusteringRef}
                            workspaceId={currentWorkspaceDirectory?.id}
                            workspaceDirectoryPath={currentWorkspaceDirectory?.path || ''}
                            fileIds={toOrganizeFileIds}
                            onSaveVirtualDirectory={handleSaveSmartClusteringVDir}
                            onSaveStateChange={setSmartClusterSaveState}
                            inspectedFile={inspectedFile}
                            onInspectedFileChange={setInspectedFile}
                            onBack={() => setStage('mode-select')}
                          />
                        )}

                        {stage === 'external-ai' && (
                          <ExternalAiGuideView
                            key={
                              currentWorkspaceDirectory?.id ??
                              currentWorkspaceDirectory?.path ??
                              'default'
                            }
                            ref={externalAiGuideRef}
                            files={toOrganizeFiles}
                            highFrequencyTags={highFrequencyTags}
                            workspaceDirectoryPath={currentWorkspaceDirectory?.path || ''}
                            step={externalAiStep}
                            onStepChange={setExternalAiStep}
                            onPromptChange={handleExternalAiPromptChange}
                            onPromptReadyChange={setExternalAiPromptReady}
                            highlightStep2Seq={externalAiStep2HighlightSeq}
                            onStep2HighlightComplete={handleExternalAiStep2HighlightComplete}
                            initialName={initialVDirInfo?.name || draft?.name}
                            initialStrategy={initialVDirInfo?.strategy || draft?.strategy}
                            onCanSubmitTreeChange={setCustomTreeCanSubmit}
                            onSubmitTree={(name, strategy, tree) => {
                              setDraft({
                                name,
                                strategy,
                                source: 'external-ai'
                              })
                              handleCustomSubmit(name, strategy, tree)
                            }}
                            onBack={handleBack}
                          />
                        )}

                        {stage === 'custom-tree' && (
                          <CustomTreeView
                            ref={customTreeRef}
                            initialName={initialVDirInfo?.name || draft?.name}
                            initialStrategy={initialVDirInfo?.strategy || draft?.strategy}
                            workspaceDirectoryPath={currentWorkspaceDirectory?.path || ''}
                            isExternalAi={
                              draft?.source === 'external-ai' || organizeMode === 'external-ai'
                            }
                            knownExternalPrompts={externalAiKnownPrompts}
                            onPastedPromptDetected={handleExternalAiPastedPromptDetected}
                            onBack={handleBack}
                            onCanSubmitChange={setCustomTreeCanSubmit}
                            onSubmit={(name, strategy, tree) => {
                              handleCustomSubmit(name, strategy, tree)
                            }}
                          />
                        )}

                        {stage === 'candidates' &&
                          (organizeMode === 'identity-blueprint' ? (
                            <IdentityBlueprintSelectView
                              workspaceId={currentWorkspaceDirectory?.id}
                              workspaceDirectoryPath={currentWorkspaceDirectory?.path || ''}
                              fileIds={toOrganizeFileIds}
                              onSelectStructure={handleSelectIdentityStructure}
                              onBack={() => setStage('mode-select')}
                            />
                          ) : (
                            <CandidatesView
                              candidates={candidates}
                              isLoading={isGeneratingCandidates}
                              organizeMode={organizeMode}
                              onSelectCandidate={handleSelectCandidate}
                              isLimitPredict={isLimitPredict}
                              onRegenerate={generateCandidates}
                              onSwitchToExternalAi={handleSwitchToExternalAi}
                            />
                          ))}

                        {stage === 'structure' && (
                          <StructureView
                            tree={displayTree}
                            isReadOnly={isReadOnly}
                            organizeMode={organizeMode}
                            draft={draft}
                            candidate={selectedCandidate}
                            isGenerating={isGeneratingTree}
                            onReorganize={() =>
                              selectedCandidate && handleSelectCandidate(selectedCandidate)
                            }
                            onDeleteNode={handleDeleteTreeNode}
                            onRenameNode={handleRenameTreeNode}
                            onAddSubdir={handleAddSubdirTreeNode}
                            onMoveNodeOrFile={handleMoveNodeOrFile}
                            highFrequencyTags={highFrequencyTags}
                            currentVDir={currentVDir}
                          />
                        )}

                        {stage === 'organizing' && (
                          <OrganizingView
                            tree={displayTree}
                            progressInfo={progressInfo}
                            isPaused={isPaused}
                            organizeMode={organizeMode}
                            draft={draft}
                            candidate={selectedCandidate}
                            toOrganizeFiles={toOrganizeFiles}
                            highFrequencyTags={highFrequencyTags}
                          />
                        )}

                        {stage === 'done' && (
                          <DoneView
                            tree={displayTree}
                            organizeMode={organizeMode}
                            onReorganize={handleReorganize}
                            onRescue={() => handleRescue(true)}
                            isRescuing={isRescuing}
                            isAutoRescuing={isAutoRescuing}
                            onAutoRescue={handleAutoRescue}
                            onStopRescue={handleStopRescue}
                            onUndoLastRescue={handleUndoLastRescue}
                            onApplySuggestedDir={handleApplySuggestedDir}
                            onGoToSettings={() =>
                              useSettingsStore
                                .getState()
                                .openSettings(SettingsCategory.AI_ENGINE_CONFIG)
                            }
                            hasRescueFailed={hasRescueFailed}
                            progressInfo={progressInfo}
                            draft={draft}
                            candidate={selectedCandidate}
                            currentVDir={currentVDir}
                            options={options}
                            setOptions={setOptions}
                            onDeleteNode={handleDeleteTreeNode}
                            onRenameNode={handleRenameTreeNode}
                            onAddSubdir={handleAddSubdirTreeNode}
                            onMoveNodeOrFile={handleMoveNodeOrFile}
                            toOrganizeFiles={toOrganizeFiles}
                            highFrequencyTags={highFrequencyTags}
                            inspectedFile={inspectedFile}
                            onInspectedFileChange={setInspectedFile}
                          />
                        )}
                      </>
                    )}
                  </div>
                )
              }
            ]}
          />
          {!isWorkspaceActive && currentWorkspaceDirectory && (
            <RestrictedFeatureOverlay
              type={currentWorkspaceDirectory.type || 'SPEEDY'}
              targetName={currentWorkspaceDirectory.name}
              targetId={currentWorkspaceDirectory.id!}
              onSuccess={() => {
                fetchProfile()
                window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
                loadWorkspaceDirectories()
              }}
            />
          )}
        </div>

        {showEditStrategy && (
          <EditStrategyDialog
            open={showEditStrategy}
            initialStrategy={draft?.strategy || ''}
            onClose={() => setShowEditStrategy(false)}
            onSubmit={newStrategy => {
              if (draft) {
                setDraft({ ...draft, strategy: newStrategy })
                if (selectedCandidate) {
                  setSelectedCandidate({ ...selectedCandidate, strategy: newStrategy })
                }
              }
            }}
          />
        )}

        <Dialog open={showBackConfirm} onOpenChange={setShowBackConfirm}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>{t('停止整理并返回？')}</DialogTitle>
            </DialogHeader>
            <DialogDescription className="text-sm text-muted-foreground py-2">
              {t('正在进行 AI 文件分类，返回上一级将停止当前的分类进程，是否继续？')}
            </DialogDescription>
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={() => setShowBackConfirm(false)}>
                {t('继续整理')}
              </Button>
              <Button variant="destructive" onClick={handleBackConfirm}>
                {t('停止并返回')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog
          open={!!deleteConfirmNodeKey}
          onOpenChange={open => !open && cancelDeleteTreeNode()}
        >
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>{t('确定要删除该目录吗？')}</DialogTitle>
            </DialogHeader>
            <DialogDescription className="text-sm text-muted-foreground py-2 leading-relaxed">
              {t('确定要删除目录「{name}」吗？该目录下的所有文件将被移至未归类列表中。', {
                name: deleteConfirmNodeName || deleteConfirmNodeKey || ''
              })}
            </DialogDescription>
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={cancelDeleteTreeNode}>
                {t('取消')}
              </Button>
              <Button variant="destructive" onClick={confirmDeleteTreeNode}>
                {t('确认删除')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={showGuidanceDialog} onOpenChange={setShowGuidanceDialog}>
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>{t('指导方案生成')}</DialogTitle>
            </DialogHeader>
            <DialogDescription className="text-sm text-muted-foreground mb-4">
              {t('请输入指导 AI 生成方案的提示词，AI 将以此为蓝本重新构思并生成 3 份整理方案')}
            </DialogDescription>
            <textarea
              className="w-full min-h-[200px] p-3 rounded-xl border border-border bg-background text-sm resize-y focus:outline-none focus:ring-2 focus:ring-primary/50 placeholder:text-muted-foreground/60"
              placeholder={t('请描述您的整理需求，例如：以设计师视角整理素材文件')}
              value={guidancePrompt || getDefaultGuidancePrompt()}
              onChange={e => setGuidancePrompt(e.target.value)}
            />
            <DialogFooter className="gap-2">
              <Button variant="outline" onClick={() => setShowGuidanceDialog(false)}>
                {t('取消')}
              </Button>
              <Button variant="outline" onClick={resetGuidancePrompt}>
                {t('恢复示例')}
              </Button>
              <Button onClick={handleGuideGeneration}>{t('生成方案')}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
      <PaymentFlowDialog
        open={showRegenerateFirecoreConfirm}
        onOpenChange={setShowRegenerateFirecoreConfirm}
        cost={(computed_limits?.regenerate_vdir_cost as number) ?? 0}
        operationName={t('重新生成虚拟目录')}
        firecoreOperationType="spend_regenerate_vdir"
        metadata={{ vdirId: currentVDir?.id }}
        onSuccess={handleRegenerateSaveAfterFirecoreConfirm}
      />
    </>
  )
}
