import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import { Organize } from '../index'
import { useOrganizeState } from '../hooks/useOrganizeState'

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/organize', search: '' }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()]
}))

vi.mock('@app/languages', () => ({
  t: (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), params[k])
      }
      return res
    }
    return key
  },
  $t: (key: string) => key,
  Translate: ({ children }: any) => children,
  i18nScope: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: (s: string) => s, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (s: string) => s,
    activeLanguage: 'zh-CN',
    defaultLanguage: 'zh-CN'
  })
}))

vi.mock('../hooks/useOrganizeState', () => ({
  useOrganizeState: vi.fn()
}))

vi.mock('../components/StageBreadcrumb', () => ({
  StageBreadcrumb: () => <div data-testid="stage-breadcrumb" />
}))

vi.mock('../components/OrganizeSidebar', () => ({
  OrganizeSidebar: () => <div data-testid="organize-sidebar" />
}))

vi.mock('../components/OrganizeLeftFilePane', () => ({
  OrganizeLeftFilePane: (props: any) => (
    <div
      data-testid="organize-left-file-pane"
      data-show-filtered-badge={String(Boolean(props.showFilteredBadge))}
    />
  )
}))

vi.mock('../components/RootModeSelectView', () => ({
  RootModeSelectView: () => <div data-testid="root-mode-select-view" />
}))

vi.mock('../../DirectoryHeader', () => ({
  DirectoryHeader: () => <div data-testid="directory-header" />
}))

vi.mock('../../common/SplitPane', () => ({
  SplitPane: ({ sections }: any) => (
    <div>
      {sections.map((s: any) => (
        <div key={s.id}>{s.content}</div>
      ))}
    </div>
  )
}))

function buildBaseOrganizeState(overrides: Record<string, any> = {}) {
  return {
    currentWorkspaceDirectory: {
      id: 1,
      path: 'D:\\ws\\demo',
      name: 'demo',
      bound_workflow_id: null
    },
    dimensionGroups: [],
    workspaceDirectories: [],
    loadWorkspaceDirectories: vi.fn(),
    showDirectoryDropdown: false,
    setShowDirectoryDropdown: vi.fn(),
    isWorkspaceActive: true,
    viewMode: 'grid',
    setViewMode: vi.fn(),
    stage: 'mode-select',
    setStage: vi.fn(),
    organizeMode: 'fast-organize',
    setOrganizeMode: vi.fn(),
    incrementalVdId: null,
    initialDraftTree: [],
    handleSelectIncrementalVd: vi.fn(),
    isLimitPredict: false,
    isLoadingFiles: false,
    toOrganizeFiles: [{ id: 101, name: 'a.jpg', path: 'D:\\ws\\demo\\a.jpg' }],
    candidates: [],
    isGeneratingCandidates: false,
    generateCandidates: vi.fn(),
    selectedCandidate: null,
    setSelectedCandidate: vi.fn(),
    draftTree: [],
    setDraftTree: vi.fn(),
    draft: null,
    setDraft: vi.fn(),
    progressInfo: null,
    isPaused: false,
    finalTree: [],
    displayTree: [],
    unmatchedCount: 0,
    hasRescueFailed: false,
    currentVDir: null,
    virtualDirectories: [],
    options: { skipEmptyDirs: false },
    setOptions: vi.fn(),
    showBackConfirm: false,
    setShowBackConfirm: vi.fn(),
    showGuidanceDialog: false,
    setShowGuidanceDialog: vi.fn(),
    guidancePrompt: '',
    setGuidancePrompt: vi.fn(),
    resetGuidancePrompt: vi.fn(),
    showEditStrategy: false,
    setShowEditStrategy: vi.fn(),
    executeStartOrganize: vi.fn(),
    showStartDropdown: false,
    setShowStartDropdown: vi.fn(),
    showSaveDropdown: false,
    setShowSaveDropdown: vi.fn(),
    isRegenerate: false,
    isRegenerateFree: false,
    showRegenerateFirecoreConfirm: false,
    setShowRegenerateFirecoreConfirm: vi.fn(),
    isGeneratingTree: false,
    handleModeSelect: vi.fn(),
    handleSwitchToExternalAi: vi.fn(),
    handleGuideGeneration: vi.fn(),
    handleSelectCandidate: vi.fn(),
    handleCustomSubmit: vi.fn(),
    handleStartOrganize: vi.fn(),
    handlePause: vi.fn(),
    handleResume: vi.fn(),
    handleEnd: vi.fn(),
    handleReorganizeFromOrganizing: vi.fn(),
    handleSave: vi.fn(),
    handleRegenerateSaveAfterFirecoreConfirm: vi.fn(),
    handleReorganize: vi.fn(),
    canGoBack: false,
    handleBack: vi.fn(),
    canForward: false,
    handleForward: vi.fn(),
    handleBackConfirm: vi.fn(),
    handleRescue: vi.fn(),
    isAutoRescuing: false,
    isRescuing: false,
    handleAutoRescue: vi.fn(),
    handleStopRescue: vi.fn(),
    handleUndoLastRescue: vi.fn(),
    handleApplySuggestedDir: vi.fn(),
    initialVDirInfo: null,
    fetchProfile: vi.fn(),
    computed_limits: {},
    handleDeleteTreeNode: vi.fn(),
    deleteConfirmNodeKey: null,
    deleteConfirmNodeName: '',
    cancelDeleteTreeNode: vi.fn(),
    confirmDeleteTreeNode: vi.fn(),
    handleRenameTreeNode: vi.fn(),
    handleAddSubdirTreeNode: vi.fn(),
    handleMoveNodeOrFile: vi.fn(),
    handleSelectDraftVDir: vi.fn(),
    handleDeleteDraftVDir: vi.fn(),
    resetOrganizeState: vi.fn(),
    loadVirtualDirectories: vi.fn(),
    highFrequencyTags: new Set<string>(),
    executeBatchRename: vi.fn(),
    isExecutingRename: false,
    saveBatchTags: vi.fn(),
    isSavingTags: false,
    deleteTagGlobally: vi.fn(),
    trashDuplicateFiles: vi.fn(),
    isTrashingDuplicates: false,
    loadFilesToOrganize: vi.fn(),
    organizeCapacityLimit: 3000,
    isCapacityExceeded: false,
    capacityExceededCount: 0,
    showCapacityLimitDialog: false,
    setShowCapacityLimitDialog: vi.fn(),
    handleGoToAnalyzedPage: vi.fn(),
    handleLimitToFirst3000Files: vi.fn(),
    handleBypassLimitAndOrganizeAll: vi.fn(),
    handleAttemptEnterModeSelect: vi.fn(),
    bypassCapacityLimit: false,
    organizeFileLimitOverride: null,
    rawToOrganizeCount: 1,
    ...overrides
  }
}

describe('Organize 工作流预置目录树模式卡片展示回归测试', () => {
  const mockWorkflow = {
    id: 'builtin.workflow.photography-raw',
    name: '专业摄影底片管理',
    preset_directory_tree: [{ name: '01_精选RAW', children: [] }]
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as any).electronAPI = {
      getLocalWorkflows: vi.fn().mockResolvedValue({
        success: true,
        data: [mockWorkflow]
      })
    }
  })

  it('currentWorkspaceDirectory 快照陈旧但 workspaceDirectories 已刷新 bound_workflow_id 时，应展示【工作流预置目录树】卡片', async () => {
    ;(useOrganizeState as any).mockReturnValue(
      buildBaseOrganizeState({
        currentWorkspaceDirectory: {
          id: 1,
          path: 'D:\\ws\\demo',
          name: 'demo',
          bound_workflow_id: null
        },
        workspaceDirectories: [
          {
            id: 1,
            path: 'D:\\ws\\demo',
            name: 'demo',
            bound_workflow_id: 'builtin.workflow.photography-raw'
          }
        ]
      })
    )

    render(<Organize />)

    await waitFor(() => {
      expect(screen.getByText('工作流预置目录树')).toBeDefined()
      expect(screen.getByText('专业摄影底片管理')).toBeDefined()
    })
  })

  it('仅 workspace_config.workflowId 有值（bound_workflow_id 为空）时，应兜底解析并展示【工作流预置目录树】卡片', async () => {
    ;(useOrganizeState as any).mockReturnValue(
      buildBaseOrganizeState({
        currentWorkspaceDirectory: {
          id: 1,
          path: 'D:\\ws\\demo',
          name: 'demo',
          bound_workflow_id: null,
          workspace_config: {
            schemaVersion: 1,
            status: 'ready',
            workflowId: 'builtin.workflow.photography-raw',
            policyVersion: 2,
            baseAIConfig: { enableAutoTagging: true }
          }
        },
        workspaceDirectories: []
      })
    )

    render(<Organize />)

    await waitFor(() => {
      expect(screen.getByText('工作流预置目录树')).toBeDefined()
      expect(screen.getByText('专业摄影底片管理')).toBeDefined()
    })
  })

  it('首次挂载 getLocalWorkflows 返回空列表时，检测到已绑定工作流 ID 应自动补拉并展示卡片', async () => {
    const getLocalWorkflows = vi
      .fn()
      .mockResolvedValueOnce({ success: true, data: [] })
      .mockResolvedValueOnce({ success: true, data: [mockWorkflow] })
    ;(window as any).electronAPI = { getLocalWorkflows }
    ;(useOrganizeState as any).mockReturnValue(
      buildBaseOrganizeState({
        currentWorkspaceDirectory: {
          id: 1,
          path: 'D:\\ws\\demo',
          name: 'demo',
          bound_workflow_id: 'builtin.workflow.photography-raw'
        }
      })
    )

    render(<Organize />)

    await waitFor(() => {
      expect(screen.getByText('工作流预置目录树')).toBeDefined()
      expect(screen.getByText('专业摄影底片管理')).toBeDefined()
    })
    expect(getLocalWorkflows).toHaveBeenCalledTimes(2)
  })

  it('全新整理完成并自动保存草稿时（initialDraftTree 为空），不应显示「已过滤前次已整理文件」徽标', () => {
    ;(useOrganizeState as any).mockReturnValue(
      buildBaseOrganizeState({
        stage: 'done',
        organizeMode: 'fast-organize',
        incrementalVdId: null,
        currentVDir: { id: 9, name: '未命名草稿', source: 'draft' },
        draft: { name: '未命名草稿', strategy: '', source: 'draft' },
        initialDraftTree: [],
        finalTree: [
          {
            name: '01-选题灵感与策划库',
            files: [{ id: 101, name: 'a.mp4' }],
            fileCount: 1,
            subdirectories: []
          }
        ]
      })
    )

    render(<Organize />)

    expect(
      screen.getByTestId('organize-left-file-pane').getAttribute('data-show-filtered-badge')
    ).toBe('false')
  })

  it('从已有草稿恢复且 initialDraftTree 含有前次已归类文件时，应显示「已过滤前次已整理文件」徽标', () => {
    ;(useOrganizeState as any).mockReturnValue(
      buildBaseOrganizeState({
        stage: 'structure',
        organizeMode: 'fast-organize',
        incrementalVdId: null,
        currentVDir: { id: 9, name: '历史草稿', source: 'draft' },
        draft: { name: '历史草稿', strategy: '', source: 'draft' },
        initialDraftTree: [
          {
            name: '01-选题灵感与策划库',
            files: [{ id: 101, name: 'a.mp4' }],
            fileCount: 1,
            subdirectories: []
          }
        ]
      })
    )

    render(<Organize />)

    expect(
      screen.getByTestId('organize-left-file-pane').getAttribute('data-show-filtered-badge')
    ).toBe('true')
  })

  it('增量整理已有虚拟目录且 initialDraftTree 含有前次已归类文件时，应显示「已过滤前次已整理文件」徽标', () => {
    ;(useOrganizeState as any).mockReturnValue(
      buildBaseOrganizeState({
        stage: 'structure',
        organizeMode: 'incremental-organize',
        incrementalVdId: 7,
        currentVDir: { id: 7, name: '我的视频库', source: 'vdir' },
        initialDraftTree: [
          {
            name: '01-选题灵感与策划库',
            files: [{ id: 101, name: 'a.mp4' }],
            fileCount: 1,
            subdirectories: []
          }
        ]
      })
    )

    render(<Organize />)

    expect(
      screen.getByTestId('organize-left-file-pane').getAttribute('data-show-filtered-badge')
    ).toBe('true')
  })
})
