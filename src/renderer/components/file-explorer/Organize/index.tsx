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
import { SettingsCategory, WorkspaceDirectory } from '@firefly/types'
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
import { CardSizePopover } from '../../common/CardSizePopover'
import { MiniViewDisplaySettingsPopover } from '../../common/MiniViewDisplaySettingsPopover'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { toast } from '../../common/Toast'
import { useAnalyzedDirectoryStore } from '../../../stores/analyzed-directory-store'
import { useFileExplorerStore } from '../../../stores/app-store'
import { useSearchStore } from '../../../stores/search-store'
import { PAGE_IDS } from '../../../constants/page-ids'
import { RestrictedFeatureOverlay } from '../../common/RestrictedFeatureOverlay'
import { PaymentFlowDialog } from '../../tier/PaymentFlowDialog'

import { useSettingsStore } from '../../../stores/settings-store'
import { useOrganizeState } from './hooks/useOrganizeState'
import { StageBreadcrumb } from './components/StageBreadcrumb'
import { OrganizeSidebar } from './components/OrganizeSidebar'
import { RootModeSelectView } from './components/RootModeSelectView'
import { BatchRenameView } from './components/BatchRenameView'
import { BatchTagView } from './components/BatchTagView'
import { BatchDuplicateView } from './components/BatchDuplicateView'
import { ModeSelectView } from './components/ModeSelectView'
import { ExternalAiGuideView } from './components/ExternalAiGuideView'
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
    showBatchLimitConfirm,
    setShowBatchLimitConfirm,
    executeStartOrganize,
    handleSelectFilesToOrganize,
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
  const [customTreeCanSubmit, setCustomTreeCanSubmit] = useState<boolean>(false)

  // 始终持有最新 inspectedFile 的引用，用于“点击已选中文件则取消选中”的可靠判断，
  // 避免依赖 FileExplorerLayout 受控 selectedIds 同步的竞态延迟
  const inspectedFileRef = useRef<any | null>(null)
  useEffect(() => {
    inspectedFileRef.current = inspectedFile
  }, [inspectedFile])

  const handleClearInspectedFile = useCallback(() => {
    setInspectedFile(null)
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

  const hasClassifiedInTree = useMemo(() => {
    const tree = finalTree?.length ? finalTree : draftTree
    if (!Array.isArray(tree) || tree.length === 0) return false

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
    return checkNode(tree)
  }, [finalTree, draftTree])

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

  useEffect(() => {
    let isMounted = true
    window.electronAPI
      ?.getLocalWorkflows?.()
      .then((res: any) => {
        if (isMounted && res?.success && Array.isArray(res.data) && res.data.length > 0) {
          setWorkflows(res.data)
        }
      })
      .catch((err: unknown) => {
        // 禁止静默降级：IPC 通道缺失或主进程异常显式打印日志
        console.warn('[Organize] 获取本地工作流列表失败:', err)
      })
    return () => {
      isMounted = false
    }
  }, [])

  // 解析当前工作目录绑定的工作流实体
  const boundWorkflow = useMemo(() => {
    const boundId = currentWorkspaceDirectory?.bound_workflow_id
    if (!boundId) return null
    return workflows.find((w: any) => w.id === boundId) || null
  }, [currentWorkspaceDirectory?.bound_workflow_id, workflows])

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
            const store = useAnalyzedDirectoryStore.getState()
            await store.setCurrentWorkspaceDirectory(dir)
            setShowDirectoryDropdown(false)
          }}
          onAddWorkspaceDirectory={async type => {
            const res = await window.electronAPI!.utils.showOpenDialog({
              properties: ['openDirectory']
            })
            if (!res.canceled && res.filePaths.length > 0) {
              const p = res.filePaths[0]
              const n = p.split(/[\\/]/).pop() || p
              const newDir: WorkspaceDirectory = {
                path: p,
                name: n,
                type,
                recursive: true,
                isActive: true,
                createdAt: new Date(),
                updatedAt: new Date()
              }
              try {
                await window.electronAPI!.addWorkspaceDirectory(newDir)
                await loadWorkspaceDirectories()
                const { isPathEqual } = window.electronAPI!.utils
                const allDirs = await window.electronAPI!.getAllWorkspaceDirectories()
                const official = allDirs.find(d => isPathEqual(d.path, p))
                const target = official || newDir
                await window.electronAPI!.setCurrentWorkspaceDirectory(target.path)
                const store = useAnalyzedDirectoryStore.getState()
                await store.setCurrentWorkspaceDirectory(target)
                // 切换工作区前清空旧文件列表，防止旧文件与新工作区路径混用造成缩略图 404
                const explorerStore = useFileExplorerStore.getState()
                explorerStore.setFiles([])
                explorerStore.setDirectories([])
                explorerStore.setSelectedFiles([])
                navigate('/real-directory')
                if (target?.id) {
                  useSettingsStore.getState().openWorkspaceSettings({
                    workspaceId: target.id,
                    targetTab: 'wizard'
                  })
                }
              } catch (e: any) {
                toast.error(e?.message || t('添加工作目录失败'))
              }
            }
          }}
          dropdownRef={dropdownRef}
          onSearch={kw => {
            setAnalyzedDirectoryKeyword(kw)
          }}
        />

        <div className="flex items-center justify-between px-4 py-2 bg-[var(--surface-toolbar)] border-b border-[var(--surface-band-border)] surface-elev-1 dark:shadow-none gap-2 flex-nowrap min-w-0 overflow-hidden min-h-12">
          <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
            <div className="flex items-center -space-x-px shrink-0">
              <Button
                variant="outline"
                size="sm"
                onClick={handleBack}
                disabled={!canGoBack}
                className="rounded-r-none gap-0.5 text-muted-foreground hover:text-foreground h-6 px-1.5 text-xs shrink-0"
                title={t('返回')}
              >
                <MaterialIcon icon="arrow_back" className="text-xs shrink-0" />
                <span className="truncate">{t('返回')}</span>
              </Button>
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
              <Button
                size="sm"
                onClick={() => {
                  setDraft({
                    name: '',
                    strategy: '',
                    source: 'external-ai'
                  })
                  setStage('custom-tree')
                }}
                className="text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 h-8 shrink-0"
                title={t('第三方 AI 已生成目录结构，下一步')}
              >
                <MaterialIcon icon="file_download" className="text-sm shrink-0" />
                <span className="truncate">{t('第三方 AI 已生成目录结构，下一步')}</span>
              </Button>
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
                <Button
                  size="sm"
                  onClick={handleStartOrganize}
                  className="rounded-xl text-xs gap-1.5 bg-primary hover:bg-primary/90 px-4 font-bold shadow-md shadow-primary/10 transition-all hover:scale-[1.01] active:scale-[0.98] h-8 shrink-0"
                  title={t('开始整理')}
                >
                  <MaterialIcon icon="play_circle" className="text-sm shrink-0" />
                  <span className="truncate">{t('开始整理')}</span>
                </Button>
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
              <Button
                size="sm"
                onClick={handleSave}
                className="group relative overflow-hidden rounded-xl text-xs gap-1.5 bg-primary hover:bg-primary/95 text-primary-foreground font-bold px-6 py-2 transition-all duration-300 shrink min-w-0 max-w-[180px] sm:max-w-[220px]"
                title={t('保存虚拟目录，支持后续继续整理和增量整理')}
              >
                {/* 划过光线动画层 */}
                <span className="btn-shimmer-effect" />
                <MaterialIcon icon="save" className="text-sm relative z-10 shrink-0" />
                <span className="relative z-10 truncate">{t('保存虚拟目录')}</span>
              </Button>
            )}
          </div>
        </div>

        {/* 容量超限横幅：仅在批量整理工作台各阶段中按需显示，不在主页或卫星工具中显示 */}
        {isMainOrganizeStage &&
          rawToOrganizeCount > organizeCapacityLimit &&
          !isCapacityBannerHidden && (
            <HintBanner
              icon={<MaterialIcon icon="dataset" className="text-base text-amber-500" />}
              className="shrink-0 py-2.5 border-b border-amber-500/20 text-amber-600 dark:text-amber-400"
              onClose={() => setIsCapacityBannerHidden(true)}
              actions={
                <div className="flex items-center gap-3">
                  {/* 当处于切片状态（前 N 个）时：展示次要弱化操作“我了解风险，仍要整理全部文件”，供用户按需展开全量 */}
                  {organizeFileLimitOverride !== null ? (
                    <Button
                      variant="link"
                      size="sm"
                      onClick={handleBypassLimitAndOrganizeAll}
                      className="text-xs text-muted-foreground hover:text-amber-600 dark:hover:text-amber-400 p-0 h-auto underline-offset-4 hover:underline shrink-0"
                      title={t(
                        '单次超大规模计算将显著增加内存占用与 AI 响应耗时（O(N²) 复杂度），且目录聚类颗粒度可能变宽'
                      )}
                    >
                      {t('我了解风险，仍要整理全部 {count} 个文件', {
                        count: rawToOrganizeCount.toLocaleString()
                      })}
                    </Button>
                  ) : (
                    /* 当处于全量整理时：展示主要推荐操作“仅整理前 N 个 (即刻开始)”，供用户一键降级为安全模式 */
                    <Button
                      size="sm"
                      onClick={handleLimitToFirst3000Files}
                      className="h-6 text-[11px] px-2.5 bg-amber-500 hover:bg-amber-600 text-white font-medium shadow-xs shrink-0"
                    >
                      <MaterialIcon icon="bolt" className="mr-1 text-xs" />
                      {t('仅整理前 {limit} 个 (即刻开始)', {
                        limit: organizeCapacityLimit.toLocaleString()
                      })}
                    </Button>
                  )}

                  {/* 辅助操作：前往手动筛选 */}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={handleGoToAnalyzedPage}
                    className="h-6 text-[11px] px-2 border-amber-500/30 hover:bg-amber-500/10 text-amber-600 dark:text-amber-400 shrink-0"
                  >
                    <MaterialIcon icon="checklist" className="mr-1 text-xs" />
                    {t('前往手动筛选')}
                  </Button>
                </div>
              }
            >
              {organizeFileLimitOverride !== null
                ? t(
                    '已截取前 {limit} 个文件整理（原共 {count} 个，超出单批建议 {limit} 个）。其余文件保留在原目录：',
                    {
                      limit: organizeFileLimitOverride.toLocaleString(),
                      count: rawToOrganizeCount.toLocaleString()
                    }
                  )
                : bypassCapacityLimit
                  ? t(
                      '当前为全量整理模式（共 {count} 个，超出单批建议 {limit} 个）。单次大规模计算将显著增加 AI 耗时与内存：',
                      {
                        count: rawToOrganizeCount.toLocaleString(),
                        limit: organizeCapacityLimit.toLocaleString()
                      }
                    )
                  : t(
                      '待整理文件较多（共 {count} 个，超出单批建议 {limit} 个）。您可以仅整理前 {limit} 个或前往手动筛选：',
                      {
                        count: rawToOrganizeCount.toLocaleString(),
                        limit: organizeCapacityLimit.toLocaleString()
                      }
                    )}
            </HintBanner>
          )}

        <div className="flex-1 flex overflow-hidden relative">
          {/* 左侧常驻批量功能导航侧边栏 */}
          <OrganizeSidebar currentStage={stage} onSelectStage={handleSidebarSelectStage} />

          {isStandaloneStage ? (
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
          ) : (
            <SplitPane
              direction="horizontal"
              storageKey="organize-main"
              className="flex-1"
              sections={[
                {
                  id: 'file-list',
                  type: 'flex' as const,
                  defaultSize: 1,
                  minSize: 150,
                  content: (
                    <FileExplorerLayout
                      pageId={PAGE_IDS.ORGANIZE}
                      files={toOrganizeFiles}
                      selectionEnabled={false}
                      activeItem={inspectedFile}
                      selectedFileIds={
                        inspectedFile ? [inspectedFile.path || inspectedFile.id] : []
                      }
                      onFileSelect={item => {
                        const single = Array.isArray(item) ? item[0] : item
                        // 以最新 inspectedFile（ref，点击前的真实选中状态）作为权威判断：
                        // 再次点击当前已选中的文件 → 取消选择；否则选中该文件
                        const cur = Array.isArray(inspectedFileRef.current)
                          ? inspectedFileRef.current[0]
                          : inspectedFileRef.current
                        const prevId = cur?.id ?? cur?.fileId ?? cur?.path
                        const nextId =
                          (single as any)?.id ?? (single as any)?.fileId ?? (single as any)?.path
                        if (prevId && nextId && prevId === nextId) {
                          setInspectedFile(null)
                        } else {
                          setInspectedFile(single ?? null)
                        }
                      }}
                      onSelectionChange={items => {
                        const single = Array.isArray(items) && items.length > 0 ? items[0] : null
                        setInspectedFile((prev: any) => {
                          const prevId = prev?.id || prev?.fileId || prev?.path
                          const nextId =
                            (single as any)?.id || (single as any)?.fileId || (single as any)?.path
                          if (prevId && nextId && prevId === nextId) return prev
                          return single ? (single as any) : null
                        })
                      }}
                      showDetailsPanel={false}
                      showPreviewPanel={false}
                      viewMode={viewMode}
                      showsmartName={true}
                      onViewModeChange={m => setViewMode(m as any)}
                      renderToolbar={ctx => (
                        <div className="p-3 border-b flex flex-col gap-2 bg-[var(--surface-toolbar)] dark:bg-muted/10 surface-elev-1 dark:shadow-none overflow-hidden">
                          <div className="flex items-center justify-between gap-2 flex-nowrap min-w-0 overflow-hidden">
                            <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
                              <span
                                className="font-bold text-sm text-foreground shrink-0 truncate"
                                title={t('待整理文件')}
                              >
                                {t('待整理文件')}
                              </span>
                              {Boolean(
                                (incrementalVdId || currentVDir?.id || draft?.source === 'draft') &&
                                hasClassifiedInTree
                              ) && (
                                <span
                                  className="text-amber-600 dark:text-amber-400 flex items-center gap-1 text-xs font-medium shrink min-w-0 truncate"
                                  title={t('已过滤前次已整理文件')}
                                >
                                  <MaterialIcon icon="filter_alt" className="text-sm shrink-0" />
                                  <span className="truncate">{t('已过滤前次已整理文件')}</span>
                                </span>
                              )}
                            </div>
                            {/* 视图模式与显示设置 Mini 下拉弹窗 */}
                            <div className="shrink-0">
                              <MiniViewDisplaySettingsPopover
                                viewMode={ctx.viewMode}
                                onViewModeChange={ctx.setViewMode}
                                gridCardWidth={ctx.gridCardWidth}
                                onGridCardWidthChange={ctx.setGridCardWidth}
                              />
                            </div>
                          </div>
                        </div>
                      )}
                      renderFooter={() => (
                        <div className="px-3 py-1 flex items-center justify-between flex-nowrap min-w-0 overflow-hidden gap-2">
                          <span
                            className="text-xs text-muted-foreground truncate shrink min-w-0"
                            title={t('待整理文件')}
                          >
                            {t('待整理文件')}
                          </span>
                          <span className="text-xs font-medium tabular-nums shrink-0">
                            {t('{count} 个文件', { count: toOrganizeFiles.length })}
                          </span>
                        </div>
                      )}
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
                      {toOrganizeFiles.length === 0 &&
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
                              onBack={() => setStage('mode-select')}
                            />
                          )}

                          {stage === 'external-ai' && (
                            <ExternalAiGuideView
                              files={toOrganizeFiles}
                              highFrequencyTags={highFrequencyTags}
                              workspaceDirectoryPath={currentWorkspaceDirectory?.path || ''}
                              onBack={() => setStage('mode-select')}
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
                            />
                          )}
                        </>
                      )}
                    </div>
                  )
                }
              ]}
            />
          )}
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
      <Dialog
        open={location.pathname === '/organize' && showCapacityLimitDialog}
        onOpenChange={setShowCapacityLimitDialog}
      >
        <DialogContent className="sm:max-w-[540px] p-0 overflow-hidden border border-border shadow-2xl rounded-2xl">
          {/* 顶栏：暖色调柔和警示与规模量化 */}
          <div className="px-6 pt-5 pb-4 border-b border-border bg-amber-500/5">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-500 shrink-0 mt-0.5">
                <MaterialIcon icon="dataset" className="text-2xl" />
              </div>
              <div className="flex-1">
                <DialogTitle className="text-base font-semibold text-foreground flex items-center gap-2 flex-wrap">
                  {t('待整理文件规模较大')}
                  <span className="text-xs font-normal px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30">
                    {t('共 {count} 个文件', { count: capacityExceededCount })}
                  </span>
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground mt-1 leading-relaxed">
                  {t(
                    '为保障 AI 深度聚类质量与秒级响应，建议单次整理控制在 {limit} 个文件以内。请选择适合本次整理的执行方案：',
                    {
                      limit: organizeCapacityLimit.toLocaleString()
                    }
                  )}
                </DialogDescription>
              </div>
            </div>
          </div>

          {/* 主体：两大核心策略卡片 */}
          <div className="p-6 space-y-3">
            {/* 卡片 1：无阻断推荐 - 仅整理前 3,000 个文件 */}
            <div
              onClick={handleLimitToFirst3000Files}
              className="group relative border-2 border-primary/50 bg-primary/5 hover:bg-primary/10 hover:border-primary rounded-xl p-4 cursor-pointer transition-all duration-200 shadow-sm"
            >
              <div className="absolute -top-2.5 right-4 bg-primary text-primary-foreground text-[11px] font-bold px-2 py-0.5 rounded-full shadow-sm flex items-center gap-0.5">
                <MaterialIcon icon="bolt" className="text-xs" />
                {t('推荐 · 即刻开始')}
              </div>
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-primary/20 text-primary flex items-center justify-center shrink-0 mt-0.5">
                  <MaterialIcon icon="filter_3" className="text-lg" />
                </div>
                <div className="flex-1 pr-14">
                  <div className="text-sm font-semibold text-foreground flex items-center gap-1.5">
                    {t('仅整理前 {limit} 个文件', {
                      limit: organizeCapacityLimit.toLocaleString()
                    })}
                    <span className="text-[11px] font-medium text-primary">
                      ({t('不阻塞流程')})
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                    {t(
                      '优先载入前 {limit} 个文件进行 AI 聚类与分类推导。其余 {rest} 个文件安全保留原样，后续可继续分批整理。',
                      {
                        limit: organizeCapacityLimit.toLocaleString(),
                        rest: Math.max(
                          0,
                          capacityExceededCount - organizeCapacityLimit
                        ).toLocaleString()
                      }
                    )}
                  </p>
                  <div className="mt-2 flex items-center gap-1.5 text-xs text-primary font-medium">
                    <MaterialIcon icon="check_circle" className="text-sm" />
                    <span>{t('即刻进入整理流程，无需手动逐个挑选')}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* 卡片 2：精细筛选 - 前往已分析页面自定义勾选 */}
            <div
              onClick={handleGoToAnalyzedPage}
              className="group border border-border hover:border-primary/40 hover:bg-accent/40 rounded-xl p-4 cursor-pointer transition-all duration-200"
            >
              <div className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-accent text-muted-foreground group-hover:text-foreground flex items-center justify-center shrink-0 mt-0.5 transition-colors">
                  <MaterialIcon icon="checklist" className="text-lg" />
                </div>
                <div className="flex-1">
                  <div className="text-sm font-semibold text-foreground">
                    {t('前往「已分析」页面手动筛选')}
                  </div>
                  <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                    {t(
                      '按维度标签、文件大类（如仅图片/文档）或指定子目录自由组合勾选想要整理的目标文件集合。'
                    )}
                  </p>
                  <div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <MaterialIcon icon="tune" className="text-sm" />
                    <span>{t('适合需要针对特定类别进行精细化归档的场景')}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* 底栏：次要操作与全量整理链接 */}
          <DialogFooter className="px-6 py-3.5 border-t border-border bg-muted/20 flex flex-col sm:flex-row items-center justify-between gap-2">
            <Button
              variant="link"
              size="sm"
              onClick={handleBypassLimitAndOrganizeAll}
              className="text-xs text-muted-foreground hover:text-amber-600 dark:hover:text-amber-400 p-0 h-auto underline-offset-4 hover:underline"
              title={t(
                '单次超大规模计算将显著增加内存占用与 AI 响应耗时（O(N²) 复杂度），且目录聚类颗粒度可能变宽'
              )}
            >
              {t('我了解风险，仍要整理全部 {count} 个文件', {
                count: capacityExceededCount.toLocaleString()
              })}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowCapacityLimitDialog(false)}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              {t('暂不整理，留在当前页')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showBatchLimitConfirm} onOpenChange={setShowBatchLimitConfirm}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-warning font-bold">
              <MaterialIcon icon="warning" className="text-warning text-xl" />
              {t('建议减少待整理文件')}
            </DialogTitle>
          </DialogHeader>
          <DialogDescription className="py-3 text-sm text-muted-foreground leading-relaxed">
            {t('当前文件较多。建议减少待整理文件数，否则整理耗时过长可能导致失败。')}
          </DialogDescription>
          <DialogFooter className="flex-row justify-end gap-2 pt-2">
            <Button
              variant="outline"
              onClick={() => setShowBatchLimitConfirm(false)}
              className="text-xs"
            >
              {t('取消')}
            </Button>
            <Button
              variant="secondary"
              onClick={handleSelectFilesToOrganize}
              className="text-xs font-medium"
            >
              {t('去选择文件')}
            </Button>
            <Button
              onClick={() => {
                setShowBatchLimitConfirm(false)
                executeStartOrganize()
              }}
              className="text-xs font-semibold"
            >
              {t('继续整理')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
