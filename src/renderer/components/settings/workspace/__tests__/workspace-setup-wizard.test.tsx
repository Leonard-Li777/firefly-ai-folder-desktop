// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { WorkspaceSetupWizard } from '../WorkspaceSetupWizard'
import { WorkspaceDirectory } from '@firefly/types'
import { useSettingsStore } from '../../../../stores/settings-store'

// Mock 语言包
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

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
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
    activeLanguage: 'zh-CN'
  })
}))

// Mock Toast
vi.mock('../../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn()
  }
}))

describe('WorkspaceSetupWizard (Spec v1.1 §2.3, §3.3 & Ticket 04)', () => {
  const mockWorkspace: WorkspaceDirectory = {
    id: 1,
    workspace_id: 1,
    path: 'D:/mock/desktop',
    name: 'desktop',
    type: 'SPEEDY',
    recursive: true,
    isActive: true,
    workspace_config: JSON.stringify({
      schemaVersion: 1,
      status: 'pending'
    })
  }

  const mockWorkflows = [
    {
      id: 'builtin.workflow.desktop-declutter',
      name: '电脑桌面急救与杂乱清理流',
      category: 'office',
      persona: '日常行政办公',
      summary: '针对临时截图与快捷方式的急救清理',
      // 覆盖「无常见扩展名清单」分支：预览树扩展名应回退到白名单首个扩展名规则，同时提供期望权重
      extensions: JSON.stringify({
        common: [],
        weights: { '.lnk': 0.4, '.png': 0.4, '.docx': 0.2 }
      }),
      naming_template: '{YYYYMMDD}_{分类}_{原名}.{ext}',
      preset_directory_tree: JSON.stringify([
        {
          name: '01_快捷方式',
          subdirectories: [{ name: '常用办公', subdirectories: [] }]
        },
        {
          name: '02_截图草稿',
          subdirectories: []
        }
      ]),
      // 与生产预设 (organize-taxonomy-source.ts) 同构：白名单/排除规则为 IFilterRule 对象数组
      workspace_config: JSON.stringify({
        customIncludeRules: [
          {
            id: 'builtin.workflow.desktop-declutter-common-1',
            type: 'extension',
            value: '.lnk',
            isActive: true,
            isSystem: true
          },
          {
            id: 'builtin.workflow.desktop-declutter-common-2',
            type: 'extension',
            value: '.png',
            isActive: true,
            isSystem: true
          },
          {
            id: 'builtin.workflow.desktop-declutter-common-3',
            type: 'extension',
            value: '.docx',
            isActive: true,
            isSystem: true
          }
        ],
        customExcludeRules: [
          {
            id: 'builtin.workflow.desktop-declutter-ignore-1',
            type: 'directory',
            value: 'Desktop_Old_Backups',
            isActive: true,
            isSystem: true
          }
        ]
      })
    },
    {
      id: 'builtin.workflow.downloads-triage',
      name: '下载目录全景分流与清理流',
      category: 'office',
      persona: '网络下载全景分流',
      summary: '安装包与临时下载文档的一键归拢',
      extensions: JSON.stringify({ common: ['.exe', '.zip'] }),
      naming_template: '{YYYYMMDD}_{安装包名}.{ext}',
      preset_directory_tree: JSON.stringify([{ name: '01_安装程序', subdirectories: [] }]),
      // 无专属排除规则 (空数组)
      workspace_config: JSON.stringify({
        customIncludeRules: [
          {
            id: 'builtin.workflow.downloads-triage-common-1',
            type: 'extension',
            value: '.exe',
            isActive: true,
            isSystem: true
          },
          {
            id: 'builtin.workflow.downloads-triage-common-2',
            type: 'extension',
            value: '.zip',
            isActive: true,
            isSystem: true
          }
        ],
        customExcludeRules: []
      })
    },
    {
      id: 'builtin.workflow.generic-all-files',
      name: '通用全文件纳管流',
      category: 'office',
      persona: '通用文件管理',
      summary: '不限制扩展名，纳管全部受控文件',
      extensions: JSON.stringify({ common: ['.dat'] }),
      naming_template: '{YYYYMMDD}_{FileName}.{ext}',
      preset_directory_tree: '[]',
      // 空白名单
      workspace_config: JSON.stringify({
        customIncludeRules: [],
        customExcludeRules: []
      })
    },
    {
      id: 'wf-4',
      name: '创意设计流 1',
      category: 'creative',
      summary: '创意 1',
      workspace_config: '{}'
    },
    {
      id: 'wf-5',
      name: '创意设计流 2',
      category: 'creative',
      summary: '创意 2',
      workspace_config: '{}'
    },
    {
      id: 'wf-6',
      name: '娱乐生活流 1',
      category: 'entertainment',
      summary: '娱乐 1',
      workspace_config: '{}'
    },
    {
      id: 'wf-7',
      name: '娱乐生活流 2',
      category: 'entertainment',
      summary: '娱乐 2',
      workspace_config: '{}'
    },
    {
      id: 'wf-8',
      name: '测试工作流 8',
      category: 'office',
      summary: '测试 8',
      workspace_config: '{}'
    }
  ]

  const mockProfileResult = {
    detectedIntent: 'fast_archive',
    confidence: 0.9,
    stats: {
      totalSampled: 100,
      docCount: 30,
      imageCount: 40,
      videoCount: 10,
      otherCount: 20,
      durationMs: 45,
      hitTimeBudget: false,
      topExtensions: [
        { ext: '.png', count: 35 },
        { ext: '.lnk', count: 25 },
        { ext: '.docx', count: 15 },
        { ext: '.zip', count: 10 },
        { ext: '.exe', count: 10 },
        { ext: '.log', count: 5 }
      ]
    }
  }

  let mockCommitWorkspacePolicy: any

  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState({ ignoreRules: [] })

    mockCommitWorkspacePolicy = vi.fn().mockResolvedValue({
      success: true,
      policyVersion: 2,
      appliedConfig: {
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 2
      }
    })

    // Mock window.electronAPI
    ;(window as any).electronAPI = {
      getLocalWorkflows: vi.fn().mockResolvedValue({
        success: true,
        data: mockWorkflows
      }),
      utils: {
        probeDirectoryProfile: vi.fn().mockResolvedValue(mockProfileResult)
      },
      applyWorkspacePolicyMutation: mockCommitWorkspacePolicy
    }
  })

  it('AC-4.2: 步骤 1 渲染全局比例条、通栏推荐横幅、分类 Tab 与 Top 6 卡片，并支持展开/收起', async () => {
    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    // 等待工作流加载
    await waitFor(() => {
      expect(screen.getByText('工作目录工作流向导')).toBeDefined()
      expect(screen.getByText('当前目录文件构成特征')).toBeDefined()
    })

    // 全局比例条抽样数与细分分类（程序与安装包、压缩归档、快捷方式与应用）
    expect(screen.getByText(/抽样 100 个文件/)).toBeDefined()
    expect(screen.getByText('已完成多维画像嗅探')).toBeDefined()
    expect(screen.getByText('程序与安装包')).toBeDefined()
    expect(screen.getByText('压缩归档 (.zip/.7z)')).toBeDefined()
    expect(screen.getByText('快捷方式与链接')).toBeDefined()

    // 默认展示分类与卡片（mockWorkflows 共有 8 套，Top 6 限制下默认只呈现 6 套）
    expect(screen.getByText('全场景官方工作流矩阵库')).toBeDefined()
    const matches = screen.getAllByText('电脑桌面急救与杂乱清理流')
    expect(matches.length).toBeGreaterThan(0)

    // 步骤 1 卡片列表中直接显示包含扩展名徽章
    expect(screen.getAllByText('包含扩展名:').length).toBeGreaterThan(0)
    expect(screen.getAllByText('.lnk').length).toBeGreaterThan(0)
    expect(screen.getAllByText('.exe').length).toBeGreaterThan(0)
    expect(screen.getAllByText('全部受管格式').length).toBeGreaterThan(0)

    // 展开按钮初始文案
    const toggleBtn = screen.getByText(/展示所有工作流 \(共 8 套\)/)
    expect(toggleBtn).toBeDefined()

    // 点击展开
    fireEvent.click(toggleBtn)
    expect(screen.getByText('收起工作流列表 (仅展示推荐)')).toBeDefined()
    expect(screen.getByText('测试工作流 8')).toBeDefined()

    // 再次点击收起
    fireEvent.click(screen.getByText('收起工作流列表 (仅展示推荐)'))
    expect(screen.getByText(/展示所有工作流 \(共 8 套\)/)).toBeDefined()

    // 右侧纯函数预览树检查最深子目录、格式化文件示例与命名模板展示
    expect(screen.getByText('预期整理目录结构')).toBeDefined()
    expect(screen.getByText('常用办公')).toBeDefined()
    expect(screen.getByText('20261110_工作归档_示例文件.lnk')).toBeDefined()
    expect(screen.getByText('命名模板')).toBeDefined()
    expect(screen.getByText('命名样例')).toBeDefined()
    expect(screen.getByText(/安全无损/)).toBeDefined()
  })

  it('AC-4.3 & AC-4.4: 步骤 2 自动隐藏推荐横幅，精准计算实测命中数；专属排除无则彻底隐藏 DOM', async () => {
    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    await waitFor(() => {
      expect(screen.getAllByText('电脑桌面急救与杂乱清理流').length).toBeGreaterThan(0)
    })

    // 点击进入步骤 2
    const nextBtn = screen.getByRole('button', { name: /下一步/ })
    fireEvent.click(nextBtn)

    // 步骤 2 视图检查：推荐首选横幅已隐藏
    expect(screen.queryByText(/🔥 推荐首选/)).toBeNull()

    // 包含板块与实测命中数计算：
    // 白名单: .lnk (25) + .png (35) + .docx (15) = 75 / 100
    expect(screen.getByText(/基于当前目录扫描，预计将展示 75 \/ 100 个文件/)).toBeDefined()
    expect(screen.getByText(/其余 25 个非此类文件将在本软件中隐藏/)).toBeDefined()

    // 专属排除卡片存在 (Desktop_Old_Backups)
    expect(screen.getByText('Desktop_Old_Backups')).toBeDefined()

    // 返回步骤 1
    const backBtn = screen.getByRole('button', { name: /上一步：重选工作流/ })
    fireEvent.click(backBtn)

    // 选中无专属排除规则且空白名单的工作流 '通用全文件纳管流'
    const genericCard = screen.getByText('通用全文件纳管流')
    fireEvent.click(genericCard)

    // 再次进入步骤 2
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))

    // 空白名单：显示预计将展示全部 100 个文件
    expect(
      screen.getByText(
        '基于当前目录扫描，预计将展示全部 100 个文件（未启用格式过滤，所有受管文件均正常呈现）'
      )
    ).toBeDefined()

    // AC-4.4: 无专属排除项时，排除卡片彻底从 DOM 中移除 (toBeNull)
    expect(screen.queryByText('当前工作区专属排除目录与规则')).toBeNull()
  })

  it('AC-4.5 & AC-4.6: 双强主出口分别正确调用提交服务并路由，错误时呈现页内常驻错误条', async () => {
    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    await waitFor(() => {
      expect(screen.getAllByText('电脑桌面急救与杂乱清理流').length).toBeGreaterThan(0)
    })

    // 进入步骤 2
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))

    // 出口 1: 个性化微调工作目录配置 (校验暗色模式悬停可读性，禁止使用 hover:text-primary-foreground)
    const customizeBtn = screen.getByRole('button', {
      name: /个性化微调工作目录配置/
    })
    expect(customizeBtn).toBeDefined()
    expect(customizeBtn.className).not.toContain('hover:text-primary-foreground')
    expect(customizeBtn.className).toContain('dark:hover:text-primary')
    fireEvent.click(customizeBtn)

    await waitFor(() => {
      expect(mockCommitWorkspacePolicy).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          workflowId: 'builtin.workflow.desktop-declutter'
        })
      )
      expect(onFinish).toHaveBeenCalledWith('customize', expect.any(Object))
    })

    // 测试出口 2 与错误状态处理
    mockCommitWorkspacePolicy.mockResolvedValueOnce({
      success: false,
      policyVersion: 1,
      error: {
        code: 'STORAGE',
        message: '磁盘读写权限受阻，数据库更新被拒绝'
      }
    })

    const completeBtn = screen.getByRole('button', {
      name: /立即应用并进入工作目录/
    })
    fireEvent.click(completeBtn)

    // 验证常驻错误条展示
    await waitFor(() => {
      expect(screen.getByText('策略保存失败')).toBeDefined()
      expect(screen.getByText('STORAGE')).toBeDefined()
      expect(screen.getByText('磁盘读写权限受阻，数据库更新被拒绝')).toBeDefined()
    })

    // 验证重试与留在当前页按钮
    expect(screen.getByRole('button', { name: /重试保存/ })).toBeDefined()
  })

  it('步骤 2 当前工作区专属排除目录与规则过滤掉已启用全局排除规则，仅保留工作目录独有规则', async () => {
    useSettingsStore.setState({
      ignoreRules: [
        { id: 'sys-tmp', type: 'extension', value: '.tmp', isActive: true, isSystem: true },
        { id: 'sys-thumbs', type: 'file', value: 'thumbs.db', isActive: true, isSystem: true },
        { id: 'sys-ds', type: 'file', value: '.DS_Store', isActive: true, isSystem: true },
        { id: 'sys-lnk', type: 'extension', value: '.lnk', isActive: false, isSystem: true }
      ]
    })

    const workflowMixedIgnores = {
      ...mockWorkflows[0],
      workspace_config: JSON.stringify({
        customIncludeRules: [],
        customExcludeRules: [
          {
            id: 'wf-ig-1',
            type: 'extension',
            value: '.tmp',
            isActive: true,
            isSystem: true
          },
          {
            id: 'wf-ig-2',
            type: 'file',
            value: 'Thumbs.db',
            isActive: true,
            isSystem: true
          },
          {
            id: 'wf-ig-3',
            type: 'extension',
            value: '.ds_store',
            isActive: true,
            isSystem: true
          },
          {
            id: 'wf-ig-4',
            type: 'extension',
            value: '.lnk',
            isActive: true,
            isSystem: true
          },
          {
            id: 'wf-ig-5',
            type: 'directory',
            value: 'Desktop_Old_Backups',
            isActive: true,
            isSystem: true
          }
        ]
      })
    }

    ;(window as any).electronAPI.getLocalWorkflows = vi.fn().mockResolvedValue({
      success: true,
      data: [workflowMixedIgnores, ...mockWorkflows.slice(1)]
    })

    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    await waitFor(() => {
      expect(screen.getAllByText('电脑桌面急救与杂乱清理流').length).toBeGreaterThan(0)
    })

    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))

    // 同型语义(D5 v0.3 定调):extension 与 file 匹配集互斥,严禁跨类型吸收
    // - 全局 extension .tmp 同型吸收工作流 extension .tmp → 过滤
    // - 全局 file thumbs.db 同型(大小写无感)吸收 file Thumbs.db → 过滤
    // - 全局 file .DS_Store 不吸收 extension .ds_store(互斥匹配集) → 保留
    // - 全局 .lnk 已停用 → 保留;工作区独有目录 → 保留
    expect(screen.getByText('当前工作区专属排除目录与规则')).toBeDefined()
    expect(screen.getByText('Desktop_Old_Backups')).toBeDefined()
    expect(screen.getByText('.lnk')).toBeDefined()
    expect(screen.getByText('.ds_store')).toBeDefined()
    expect(screen.queryByText('.tmp')).toBeNull()
    expect(screen.queryByText('Thumbs.db')).toBeNull()

    // 提交持久化配置时也应仅包含剔除全局规则后的独有规则
    fireEvent.click(screen.getByRole('button', { name: /立即应用并进入工作目录/ }))
    await waitFor(() => {
      expect(mockCommitWorkspacePolicy).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          customExcludeRules: expect.arrayContaining([
            expect.objectContaining({ value: '.lnk' }),
            expect.objectContaining({ value: '.ds_store' }),
            expect.objectContaining({ value: 'Desktop_Old_Backups' })
          ])
        })
      )
    })
    const committedIgnores = mockCommitWorkspacePolicy.mock.calls[0][1].customExcludeRules
    expect(committedIgnores).toHaveLength(3)
  })

  it('当工作流排除规则与已启用全局规则完全重合时，隐藏当前工作区专属排除目录与规则卡片（兼容纯字符串规则）', async () => {
    useSettingsStore.setState({
      ignoreRules: [
        {
          id: 'sys-dir',
          type: 'directory',
          value: 'Desktop_Old_Backups',
          isActive: true,
          isSystem: true
        },
        { id: 'sys-tmp', type: 'extension', value: '.tmp', isActive: true, isSystem: true }
      ]
    })

    const workflowAllCoveredByGlobal = {
      ...mockWorkflows[0],
      workspace_config: JSON.stringify({
        customIncludeRules: [],
        customExcludeRules: ['Desktop_Old_Backups', '.tmp']
      })
    }

    ;(window as any).electronAPI.getLocalWorkflows = vi.fn().mockResolvedValue({
      success: true,
      data: [workflowAllCoveredByGlobal, ...mockWorkflows.slice(1)]
    })

    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    await waitFor(() => {
      expect(screen.getAllByText('电脑桌面急救与杂乱清理流').length).toBeGreaterThan(0)
    })

    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))

    expect(screen.queryByText('当前工作区专属排除目录与规则')).toBeNull()
  })

  it('AC-4.6: 策略提交失败且仅返回扁平 errorCode/errorMessage 时，页内常驻错误条应完整呈现真实错误码与错误信息，而非降级为 UNKNOWN / 策略提交未成功', async () => {
    // 模拟后端仅返回扁平的 errorCode 与 errorMessage（缺少 error 字段）
    mockCommitWorkspacePolicy.mockResolvedValueOnce({
      success: false,
      policyVersion: 0,
      errorCode: 'PERMISSION',
      errorMessage: 'WorkspacePolicyCommitService: 数据库尚未初始化且未提供 db 依赖'
    })

    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    await waitFor(() => {
      expect(screen.getAllByText('电脑桌面急救与杂乱清理流').length).toBeGreaterThan(0)
    })

    // 进入步骤 2
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }))

    // 点击立即应用并进入工作目录
    const applyBtn = screen.getByRole('button', { name: /立即应用并进入工作目录/ })
    fireEvent.click(applyBtn)

    // 断言常驻错误条呈现，且呈现真实的 PERMISSION 与错误信息，而非 UNKNOWN 或兜底的「策略提交未成功」
    await waitFor(() => {
      expect(screen.getByText('策略保存失败')).toBeDefined()
      expect(screen.getByText('PERMISSION')).toBeDefined()
      expect(
        screen.getByText('WorkspacePolicyCommitService: 数据库尚未初始化且未提供 db 依赖')
      ).toBeDefined()
    })
    expect(screen.queryByText('UNKNOWN')).toBeNull()
    expect(screen.queryByText('策略提交未成功')).toBeNull()
  })

  it('Stage B 语义向量探测与单代 epoch 状态机：成功返回时合并得分，超时优雅降级', async () => {
    const mockScoreSemantics = vi.fn().mockResolvedValue({
      status: 'ok',
      semanticScoresByWorkflowId: {
        'builtin.workflow.desktop-declutter': 0.85
      },
      unlockedWorkflowIds: ['builtin.workflow.desktop-declutter']
    })

    ;(window as any).electronAPI.utils.scoreWorkflowSemantics = mockScoreSemantics

    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    await waitFor(() => {
      expect(screen.getAllByText('电脑桌面急救与杂乱清理流').length).toBeGreaterThan(0)
    })

    // 验证 Stage B 被调用
    await waitFor(() => {
      expect(mockScoreSemantics).toHaveBeenCalled()
    })

    // 第一名与第二名分差拉开 >= 15 分时展示推荐横幅且带有高亮
    await waitFor(() => {
      expect(screen.getByText(/🔥 推荐首选/)).toBeDefined()
    })
  })

  it('AC-06: Stage B 单样本冷启动触发 (totalSampled = 1 仍正常发起 scoreWorkflowSemantics)', async () => {
    const mockScoreSemantics = vi.fn().mockResolvedValue({
      status: 'ok',
      semanticScoresByWorkflowId: {
        'builtin.workflow.desktop-declutter': 0.88
      },
      unlockedWorkflowIds: ['builtin.workflow.desktop-declutter']
    })

    ;(window as any).electronAPI.utils.probeDirectoryProfile = vi.fn().mockResolvedValue({
      detectedIntent: 'fast_archive',
      confidence: 0.8,
      stats: {
        totalSampled: 1,
        totalFiles: 1,
        countsByExt: { fountain: 1 },
        sampledFileNames: [{ stem: '大纲草稿', count: 1 }]
      }
    })
    ;(window as any).electronAPI.utils.scoreWorkflowSemantics = mockScoreSemantics

    const onFinish = vi.fn()
    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} />)

    await waitFor(() => {
      expect(mockScoreSemantics).toHaveBeenCalledTimes(1)
    })
    expect(mockScoreSemantics).toHaveBeenCalledWith(
      expect.objectContaining({
        totalFiles: 1,
        countsByExt: { fountain: 1 }
      })
    )
  })

  it('用户无需绑定工作流：Step 1 与 Step 2 底部展示「跳过向导」按钮并触发 onSkip', async () => {
    const onFinish = vi.fn()
    const onSkip = vi.fn()

    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={onFinish} onSkip={onSkip} />)

    // 等待首屏加载
    await waitFor(() => {
      expect(screen.getAllByText('电脑桌面急救与杂乱清理流').length).toBeGreaterThan(0)
    })

    // 1. Step 1 底部应渲染跳过向导按钮
    const skipBtnStep1 = screen.getByTestId('skip-wizard-btn')
    expect(skipBtnStep1).toBeDefined()
    expect(skipBtnStep1.textContent).toContain('跳过向导')

    // 点击跳过
    fireEvent.click(skipBtnStep1)
    expect(onSkip).toHaveBeenCalledTimes(1)

    // 2. 进入 Step 2
    const nextBtn = screen.getByRole('button', { name: /下一步/ })
    fireEvent.click(nextBtn)

    await waitFor(() => {
      expect(screen.getByText('包含与排除规则确认')).toBeDefined()
    })

    // Step 2 底部同样渲染跳过向导按钮
    const skipBtnStep2 = screen.getByTestId('skip-wizard-btn-step2')
    expect(skipBtnStep2).toBeDefined()
    expect(skipBtnStep2.textContent).toContain('跳过向导')

    fireEvent.click(skipBtnStep2)
    expect(onSkip).toHaveBeenCalledTimes(2)
  })

  it('冷盘/并发扫描导致首次探测超时 0 采样时自动静默重试，且重试后仍超时绝不误报空目录', async () => {
    const probeMock = vi
      .fn()
      .mockResolvedValueOnce({
        detectedIntent: 'fast_archive',
        confidence: 0,
        stats: {
          totalSampled: 0,
          docCount: 0,
          imageCount: 0,
          videoCount: 0,
          otherCount: 0,
          topExtensions: [],
          durationMs: 311,
          hitTimeBudget: true
        }
      })
      .mockResolvedValueOnce({
        detectedIntent: 'fast_archive',
        confidence: 0.9,
        stats: {
          totalSampled: 120,
          docCount: 0,
          imageCount: 0,
          videoCount: 0,
          audioCount: 120,
          otherCount: 0,
          categoryCounts: { audio: 120 },
          countsByExt: { flac: 80, mp3: 40 },
          topExtensions: [
            { ext: 'flac', count: 80 },
            { ext: 'mp3', count: 40 }
          ],
          durationMs: 42,
          hitTimeBudget: false
        }
      })
    ;(window as any).electronAPI.utils.probeDirectoryProfile = probeMock

    const { unmount } = render(
      <WorkspaceSetupWizard workspace={mockWorkspace} onFinish={vi.fn()} />
    )

    // 首次返回超时 0 采样后应保持加载态而非闪现「空目录」，并在 800ms 后自动重试拿到 120 个文件统计
    await waitFor(
      () => {
        expect(probeMock).toHaveBeenCalledTimes(2)
        expect(screen.getByText(/抽样 120 个文件/)).toBeDefined()
      },
      { timeout: 3000 }
    )
    expect(screen.queryByText('空目录 (未检测到文件)')).toBeNull()
    unmount()

    // 两次均超时 0 采样时，提示「目录读取较慢」而非误报「空目录」
    const alwaysTimeoutMock = vi.fn().mockResolvedValue({
      detectedIntent: 'fast_archive',
      confidence: 0,
      stats: {
        totalSampled: 0,
        docCount: 0,
        imageCount: 0,
        videoCount: 0,
        otherCount: 0,
        topExtensions: [],
        durationMs: 2010,
        hitTimeBudget: true
      }
    })
    ;(window as any).electronAPI.utils.probeDirectoryProfile = alwaysTimeoutMock

    render(<WorkspaceSetupWizard workspace={mockWorkspace} onFinish={vi.fn()} />)
    await waitFor(
      () => {
        expect(alwaysTimeoutMock).toHaveBeenCalledTimes(2)
        expect(screen.getByText('目录读取较慢，暂未完成统计')).toBeDefined()
      },
      { timeout: 3000 }
    )
    expect(screen.queryByText('空目录 (未检测到文件)')).toBeNull()
    expect(screen.queryByText('当前目录为空，放入文件后将自动分类整理')).toBeNull()
  })
})
