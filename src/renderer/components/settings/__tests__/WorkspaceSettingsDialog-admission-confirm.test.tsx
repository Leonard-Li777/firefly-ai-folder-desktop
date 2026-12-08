// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { WorkspaceSettingsDialog } from '../WorkspaceSettingsDialog'
import { useSettingsStore } from '../../../stores/settings-store'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'
import { WorkspaceDirectory } from '@firefly/types'

// Mock 语言包
vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (key: string) => key,
    activeLanguage: 'zh-CN',
    changeLanguage: vi.fn()
  })
}))

vi.mock('@app/languages', () => ({
  t: (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]))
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

// Mock Toast
vi.mock('../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn()
  }
}))

describe('WorkspaceSettingsDialog 美化确认对话框拦截测试 (无原生confirm)', () => {
  const mockWorkspace: WorkspaceDirectory = {
    id: 1,
    workspace_id: 1,
    path: 'D:/mock/desktop',
    name: 'desktop',
    type: 'SPEEDY',
    recursive: true,
    isActive: true,
    whitelist_patterns: [],
    workspace_config: JSON.stringify({
      schemaVersion: 1,
      status: 'ready',
      customExcludeRules: []
    })
  }

  const mockApplyWorkspacePolicyMutation = vi.fn().mockResolvedValue({ success: true })
  const mockUpdateWorkspaceWhitelist = vi.fn().mockResolvedValue({ success: true })

  beforeEach(() => {
    vi.clearAllMocks()

    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 1,
      targetWorkspaceTab: 'ignore_rules',
      ignoreRules: []
    })

    useVirtualDirectoryStore.setState({
      workspaceDirectories: [mockWorkspace],
      currentWorkspaceDirectory: mockWorkspace
    })

    usePluginCenterStore.setState({
      modules: []
    })

    window.electronAPI = {
      updateWorkspaceWhitelist: mockUpdateWorkspaceWhitelist,
      updateWorkspaceConfig: vi.fn().mockResolvedValue({ success: true }),
      applyWorkspacePolicyMutation: mockApplyWorkspacePolicyMutation,
      previewWorkspaceWhitelistImpact: vi.fn().mockResolvedValue({
        success: true,
        totalFiles: 10,
        includedFiles: 5,
        excludedFiles: 5,
        isSampled: false
      }),
      getAllWorkspaceDirectories: vi.fn().mockResolvedValue([mockWorkspace]),
      getHardwareInfo: vi.fn().mockResolvedValue(null),
      workflow: {
        getAllWorkflows: vi.fn().mockResolvedValue([
          {
            id: 'builtin.workflow.test',
            name: '测试工作流',
            category: 'office',
            persona: '日常办公',
            summary: '测试摘要',
            extensions: JSON.stringify({ common: [], weights: {} }),
            workspace_config: JSON.stringify({ customIncludeRules: [], customExcludeRules: [] })
          }
        ])
      }
    } as any
  })

  it('规则修改未保存时关闭弹窗，拦截并弹出系统中美化的 React 确认对话框，严禁调用系统原生 confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')

    render(<WorkspaceSettingsDialog />)

    // 直达文件准入与包含规则 Tab
    const input = await screen.findByPlaceholderText(
      '输入扩展名（如 png 或 .docx，回车添加，支持逗号分隔）'
    )
    fireEvent.change(input, { target: { value: 'docx' } })
    fireEvent.click(screen.getByText('添加'))

    // 确认右上角出现「保存包含与排除规则」
    expect(await screen.findByText('保存包含与排除规则')).toBeDefined()

    // 此时用户没有点击保存，而是直接点击弹窗关闭按钮 (触发 Dialog onOpenChange)
    // 模拟触发 Dialog 试图关闭：点击取消或遮罩
    const closeSettings = useSettingsStore.getState().closeWorkspaceSettings
    // 监听 closeSettings 调用
    const closeSpy = vi.spyOn(useSettingsStore.getState(), 'closeWorkspaceSettings')

    // 点击切换 Tab 触发离开拦截
    const aiEngineTabBtn = screen.getAllByText('检索式引擎')[0]
    fireEvent.click(aiEngineTabBtn)

    // 美化的 React 确认对话框弹出
    const confirmDialog = await screen.findByTestId('unsaved-admission-rules-dialog')
    expect(confirmDialog).toBeDefined()
    expect(screen.getByText('文件准入与包含规则已修改，是否保存？')).toBeDefined()

    // 绝对未调用系统原生 confirm
    expect(confirmSpy).not.toHaveBeenCalled()

    // 点击美化对话框里的【保存并继续】
    const saveBtn = screen.getByTestId('unsaved-confirm-save-btn')
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(mockApplyWorkspacePolicyMutation).toHaveBeenCalledWith(1, {
        includeExts: ['.docx']
      })
      // 成功切换到「检索式引擎」
      expect(screen.queryByTestId('unsaved-admission-rules-dialog')).toBeNull()
    })

    confirmSpy.mockRestore()
    closeSpy.mockRestore()
  })

  it('美化确认对话框中点击【不保存】，丢弃改动并继续离开', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')

    render(<WorkspaceSettingsDialog />)

    const input = await screen.findByPlaceholderText(
      '输入扩展名（如 png 或 .docx，回车添加，支持逗号分隔）'
    )
    fireEvent.change(input, { target: { value: 'xlsx' } })
    fireEvent.click(screen.getByText('添加'))

    expect(await screen.findByText('保存包含与排除规则')).toBeDefined()

    // 点击切换 Tab
    const aiEngineTabBtn = screen.getAllByText('检索式引擎')[0]
    fireEvent.click(aiEngineTabBtn)

    // 弹出美化对话框
    await screen.findByTestId('unsaved-admission-rules-dialog')

    // 点击【不保存】
    const discardBtn = screen.getByTestId('unsaved-confirm-discard-btn')
    fireEvent.click(discardBtn)

    await waitFor(() => {
      // 对话框关闭
      expect(screen.queryByTestId('unsaved-admission-rules-dialog')).toBeNull()
    })

    // 未调用保存接口
    expect(mockUpdateWorkspaceWhitelist).not.toHaveBeenCalled()
    expect(confirmSpy).not.toHaveBeenCalled()

    confirmSpy.mockRestore()
  })

  it('美化确认对话框中点击【取消】，关闭对话框并留在当前规则编辑页面', async () => {
    render(<WorkspaceSettingsDialog />)

    const input = await screen.findByPlaceholderText(
      '输入扩展名（如 png 或 .docx，回车添加，支持逗号分隔）'
    )
    fireEvent.change(input, { target: { value: 'pptx' } })
    fireEvent.click(screen.getByText('添加'))

    expect(await screen.findByText('保存包含与排除规则')).toBeDefined()

    // 触发离开
    const aiEngineTabBtn = screen.getAllByText('检索式引擎')[0]
    fireEvent.click(aiEngineTabBtn)

    await screen.findByTestId('unsaved-admission-rules-dialog')

    // 点击【取消】
    const cancelBtn = screen.getByTestId('unsaved-confirm-cancel-btn')
    fireEvent.click(cancelBtn)

    await waitFor(() => {
      expect(screen.queryByTestId('unsaved-admission-rules-dialog')).toBeNull()
    })

    // 依然停留在当前页面，右上角的保存按钮依然在
    expect(screen.getByText('保存包含与排除规则')).toBeDefined()
    expect(mockUpdateWorkspaceWhitelist).not.toHaveBeenCalled()
  })

  it('工作目录未绑定工作流时(status: pending)，打开工作目录设置直接进入 4-Tab 视图而非被向导阻断', async () => {
    // 构造一个未绑定工作流的 pending 工作区
    const pendingWorkspace: WorkspaceDirectory = {
      ...mockWorkspace,
      id: 2,
      name: 'unbound-dir',
      workspace_config: JSON.stringify({
        schemaVersion: 1,
        status: 'pending'
      })
    }

    useVirtualDirectoryStore.setState({
      workspaceDirectories: [pendingWorkspace],
      currentWorkspaceDirectory: pendingWorkspace
    })

    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 2,
      targetWorkspaceTab: null // 正常打开设置，非 wizard
    })

    render(<WorkspaceSettingsDialog />)

    // 应直接展示 4-Tab 导航（例如「检索式引擎」、「文件准入与包含排除」），而不是向导首屏「工作目录工作流向导」
    await waitFor(() => {
      expect(screen.getAllByText('检索式引擎').length).toBeGreaterThan(0)
      expect(screen.getByText('文件准入与包含排除')).toBeDefined()
      expect(screen.getAllByText('未绑定工作流').length).toBeGreaterThan(0)
      expect(screen.getByText('未绑定工作流（通用配置）')).toBeDefined()
    })

    // 不应出现向导专有的「选择工作流」步骤胶囊
    expect(screen.queryByText('选择工作流')).toBeNull()
  })

  it('在向导视图中点击【跳过向导】，退出向导模式切入 4-Tab 高级设置', async () => {
    const pendingWorkspace: WorkspaceDirectory = {
      ...mockWorkspace,
      id: 3,
      name: 'wizard-skip-dir',
      workspace_config: JSON.stringify({
        schemaVersion: 1,
        status: 'pending'
      })
    }

    useVirtualDirectoryStore.setState({
      workspaceDirectories: [pendingWorkspace],
      currentWorkspaceDirectory: pendingWorkspace
    })

    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 3,
      targetWorkspaceTab: 'wizard' // 显式进入向导
    })

    render(<WorkspaceSettingsDialog />)

    // 应展示向导中的跳过按钮
    const skipBtn = await screen.findByTestId('skip-wizard-btn')
    expect(skipBtn).toBeDefined()
    expect(skipBtn.textContent).toContain('跳过向导')

    // 点击【跳过向导】
    fireEvent.click(skipBtn)

    // 应退出向导，直接切入 4-Tab 设置页面
    await waitFor(() => {
      expect(screen.getAllByText('检索式引擎').length).toBeGreaterThan(0)
      expect(screen.getByText('文件准入与包含排除')).toBeDefined()
    })
  })

  it('工作目录设置展示「生成式提示词」Tab，按工作目录独立读取并支持恢复工作流默认', async () => {
    const mockApplyMutation = vi.fn().mockResolvedValue({ success: true })
    ;(window as any).electronAPI = {
      ...(window as any).electronAPI,
      applyWorkspacePolicyMutation: mockApplyMutation
    }

    const wfWorkspace: WorkspaceDirectory = {
      ...mockWorkspace,
      id: 10,
      name: 'photo-ws',
      workspace_config: JSON.stringify({
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 1,
        workflowId: 'builtin.workflow.photo',
        customExcludeRules: [],
        customIncludeRules: [],
        baseAIConfig: {
          analysisMode: 'full',
          videoQuotaMax: 16,
          videoCutSensitivity: 'low',
          videoSoftTokenBudget: 48,
          videoAsrDurationSec: 0,
          videoAnalyzeDurationSec: 300,
          audioAnalysisDurationSec: 0,
          enableImageOcr: false,
          ocrModelSize: 'tiny',
          maxContentSizeKb: 2048,
          extractPages: 2,
          maxDocumentOcrItems: 0,
          enableOfficeCover: false,
          reuseBasicAnalysisData: true,
          clipTextEnabled: true,
          qualityScorePrompt: '工作流默认评分提示词',
          tagGenerationPrompt: '工作流默认标签提示词',
          enableUnitRecognition: true,
          unitRecognitionPrompt: '工作流默认单元识别提示词'
        },
        overrides: {
          qualityScorePrompt: '用户自定义评分提示词',
          unitRecognitionPrompt: '用户自定义单元识别提示词'
        },
        configuredAt: Date.now()
      })
    }

    useVirtualDirectoryStore.setState({
      workspaceDirectories: [wfWorkspace],
      currentWorkspaceDirectory: wfWorkspace
    })
    useSettingsStore.setState({
      isWorkspaceSettingsOpen: true,
      targetWorkspaceId: 10,
      targetWorkspaceTab: null
    })

    render(<WorkspaceSettingsDialog />)

    const promptsTabBtn = await screen.findByText('生成式提示词')
    fireEvent.click(promptsTabBtn)

    const qualityInput = (await screen.findByLabelText('质量评分提示词')) as HTMLTextAreaElement
    const tagInput = screen.getByLabelText('标签与智能文件名生成提示词') as HTMLTextAreaElement
    expect(qualityInput.value).toBe('用户自定义评分提示词')
    expect(tagInput.value).toBe('工作流默认标签提示词')

    // 点击单项恢复工作流默认：应通过 restoreOverrideFields 清除覆盖
    const restoreBtn = screen.getAllByRole('button', { name: /恢复工作流默认/ }).pop()!
    fireEvent.click(restoreBtn)

    await waitFor(() => {
      expect(mockApplyMutation).toHaveBeenCalledWith(10, {
        restoreOverrideFields: ['qualityScorePrompt']
      })
    })

    // 切换到「最小单元识别」Tab，验证工作流默认 + 用户自定义覆盖与恢复默认
    const unitTabBtn = await screen.findByText('最小单元识别')
    fireEvent.click(unitTabBtn)

    const unitPromptInput = (await screen.findByLabelText(
      '最小单元识别提示词'
    )) as HTMLTextAreaElement
    expect(unitPromptInput.value).toBe('用户自定义单元识别提示词')

    // 点击最小单元识别提示词的「恢复工作流默认」，校验通过 restoreOverrideFields 精准删键
    mockApplyMutation.mockClear()
    const unitRestoreBtn = screen.getAllByRole('button', { name: /恢复工作流默认/ }).pop()!
    fireEvent.click(unitRestoreBtn)

    await waitFor(() => {
      expect(mockApplyMutation).toHaveBeenCalledWith(10, {
        restoreOverrideFields: ['unitRecognitionPrompt']
      })
    })
  })
})
