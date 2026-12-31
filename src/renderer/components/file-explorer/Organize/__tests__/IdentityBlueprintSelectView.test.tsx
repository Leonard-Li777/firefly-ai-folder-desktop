import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import {
  IdentityBlueprintSelectView,
  RecommendedIdentityItem,
  RecommendedStructureItem
} from '../components/IdentityBlueprintSelectView'

const { mockT, i18nState } = vi.hoisted(() => {
  const tFn = (key: string, params?: any) => {
    if (params && typeof params === 'object') {
      let res = key
      for (const k in params) {
        res = res.replace(new RegExp('\\{' + k + '\\}', 'g'), params[k])
      }
      return res
    }
    return key
  }
  return { mockT: tFn, i18nState: { activeLanguage: 'zh-CN' } }
})

// Mock 语言包
vi.mock('@app/languages', () => ({
  t: mockT,
  $t: (key: string) => key,
  Translate: ({ children }: any) => children,
  i18nScope: { t: mockT, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' },
  default: { t: mockT, activeLanguage: 'zh-CN', defaultLanguage: 'zh-CN' }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ activeLanguage: i18nState.activeLanguage, t: mockT })
}))

describe('IdentityBlueprintSelectView Component', () => {
  const mockMatchPerspectives = vi.fn()
  const mockSelectStructure = vi.fn()
  const mockOnBack = vi.fn()

  const mockIdentities: RecommendedIdentityItem[] = [
    {
      identityId: 'ui_designer',
      domainId: 'domain_creative',
      categoryId: 'cat_design',
      name: 'UI设计师',
      description: '负责界面视觉与用户交互规范',
      score: 0.92,
      breadcrumbs: ['创意与媒体', '视觉设计', 'UI设计师'],
      taskTags: ['原型', '组件库', '设计规范'],
      associatedTemplateIds: ['tpl_ui_design'],
      aliases: ['界面设计', 'GUI设计师']
    },
    {
      identityId: 'accountant',
      domainId: 'domain_finance',
      categoryId: 'cat_accounting',
      name: '财务会计',
      description: '负责财务凭证与税务审核',
      score: 0.81,
      breadcrumbs: ['商业与金融', '财务审计', '财务会计'],
      taskTags: ['发票', '凭证', '报表'],
      associatedTemplateIds: ['tpl_finance_accounting'],
      aliases: ['出纳', '财务专员']
    }
  ]

  const mockStructures: RecommendedStructureItem[] = [
    {
      templateId: 'tpl_ui_design',
      name: 'UI/UX 设计全生命周期模板',
      templateType: 'workflow',
      targetIdentities: ['ui_designer'],
      paths: ['01_需求与调研/用户访谈', '02_设计资产/设计规范', '03_交付成果/高保真原型'],
      score: 0.94,
      rationale: '与当前选中的 UI设计师 强相关，覆盖完整设计流',
      lifecycleStages: ['需求', '设计', '交付']
    },
    {
      templateId: 'tpl_finance_accounting',
      name: '标准财务会计归档模板',
      templateType: 'classification',
      targetIdentities: ['accountant'],
      paths: ['01_原始凭证/发票收据', '02_月度报表/资产负债表'],
      score: 0.83,
      rationale: '适合财务凭证与报表归档'
    }
  ]

  beforeEach(() => {
    vi.clearAllMocks()

    mockMatchPerspectives.mockResolvedValue({
      recommendedIdentities: mockIdentities,
      recommendedStructures: mockStructures
    })
    ;(window as any).electronAPI = {
      organizeRealDirectory: {
        matchPerspectivesAndStructures: mockMatchPerspectives
      }
    }
  })

  it('首启应自动触发协同推荐，并展示身份与推荐结构卡片', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[101, 102]}
        onSelectStructure={mockSelectStructure}
        onBack={mockOnBack}
      />
    )

    expect(mockMatchPerspectives).toHaveBeenCalledWith({
      workspaceId: 1,
      fileIds: [101, 102],
      naturalLanguagePrompt: '',
      language: 'zh-CN'
    })

    await waitFor(() => {
      // 检查身份树渲染
      expect(screen.getByText('UI设计师')).toBeInTheDocument()
      // 检查推荐结构卡片渲染
      expect(screen.getByText('UI/UX 设计全生命周期模板')).toBeInTheDocument()
      expect(screen.getByText('标准财务会计归档模板')).toBeInTheDocument()
    })
  })

  it('用户输入自然语言意图并回车应重新触发协同匹配', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI设计师')).toBeInTheDocument()
    })

    const input = screen.getByPlaceholderText(/搜索身份或输入诉求/)
    fireEvent.change(input, { target: { value: '摄影与短视频制作' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })

    await waitFor(() => {
      expect(mockMatchPerspectives).toHaveBeenCalledWith({
        workspaceId: 1,
        fileIds: [],
        naturalLanguagePrompt: '摄影与短视频制作',
        language: 'zh-CN'
      })
    })
  })

  it('点击结构卡片的“使用此结构”按钮应触发 onSelectStructure 回调', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI/UX 设计全生命周期模板')).toBeInTheDocument()
    })

    const useBtns = screen.getAllByText('使用此结构')
    expect(useBtns.length).toBeGreaterThan(0)
    fireEvent.click(useBtns[0])

    expect(mockSelectStructure).toHaveBeenCalledWith({
      templateId: 'tpl_ui_design',
      name: 'UI/UX 设计全生命周期模板',
      paths: ['01_需求与调研/用户访谈', '02_设计资产/设计规范', '03_交付成果/高保真原型'],
      rationale: '与当前选中的 UI设计师 强相关，覆盖完整设计流',
      identities: []
    })
  })

  it('勾选产品经理身份时，应优先置顶敏捷产品规划模板而非UI/UX设计模板', async () => {
    const pmIdentities: RecommendedIdentityItem[] = [
      {
        identityId: 'id.pm.product',
        domainId: 'domain_work_it',
        categoryId: 'cat_product_design',
        name: '产品经理 (PM)',
        description: '负责PRD需求文档与功能路线图',
        score: 0.95,
        breadcrumbs: ['数字化技术与研发', '产品规划与体验设计', '产品经理 (PM)'],
        taskTags: ['需求', 'PRD'],
        associatedTemplateIds: ['tpl_pm_product_workflow']
      }
    ]

    const pmStructures: RecommendedStructureItem[] = [
      {
        templateId: 'tpl_ui_ux_standard',
        name: '专业 UI/UX 设计素材库',
        targetIdentities: ['id.designer.ui'], // 已移除了 id.pm.product
        paths: ['10-设计规范与组件库'],
        score: 0.88,
        rationale: '设计规范'
      },
      {
        templateId: 'tpl_pm_product_workflow',
        name: '敏捷产品经理与PRD需求规划工作流',
        targetIdentities: ['id.pm.product'],
        paths: ['01-战略路线图与商业分析', '03-需求规划与PRD文档'],
        score: 0.92,
        rationale: '覆盖产品愿景规划与PRD规格书'
      }
    ]

    mockMatchPerspectives.mockResolvedValueOnce({
      recommendedIdentities: pmIdentities,
      recommendedStructures: pmStructures
    })

    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('产品经理 (PM)')).toBeInTheDocument()
    })

    // 点击复选框勾选“产品经理 (PM)”
    const pmCheckbox = screen.getByRole('checkbox', { name: /产品经理/i })
    fireEvent.click(pmCheckbox)

    // 勾选后，displayStructures 必须将 targetIdentities 包含 id.pm.product 的模板排在首位
    await waitFor(() => {
      const titles = screen.getAllByRole('heading', { level: 4 })
      const titleTexts = titles.map(el => el.textContent)
      expect(titleTexts[0]).toContain('敏捷产品经理与PRD需求规划工作流')
      expect(titleTexts[0]).not.toContain('专业 UI/UX 设计素材库')
    })
  })

  it('用户输入搜索词时应即时过滤身份列表并自动展开匹配项', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI设计师')).toBeInTheDocument()
    })

    const searchInput = screen.getByPlaceholderText(/搜索身份或输入诉求/i)
    fireEvent.change(searchInput, { target: { value: '财务' } })

    // 即时过滤：搜索自动展开命中分类，界面上应展示财务会计，而 UI设计师 被过滤隐藏
    await waitFor(() => {
      expect(screen.getByText('财务会计')).toBeInTheDocument()
      expect(screen.queryByText('UI设计师')).not.toBeInTheDocument()
      expect(screen.getByText(/搜索结果 \(1 个身份\)/i)).toBeInTheDocument()
    })

    // 输入无匹配的词时应展示友好空状态
    fireEvent.change(searchInput, { target: { value: '不存在的奇异外星人角色' } })
    await waitFor(() => {
      expect(screen.getByText(/未找到匹配“不存在的奇异外星人角色”的身份/i)).toBeInTheDocument()
    })
  })

  it('用户输入身份别名时也应精准命中该身份并自动展开', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI设计师')).toBeInTheDocument()
    })

    const searchInput = screen.getByPlaceholderText(/搜索身份或输入诉求/i)
    // 输入别名“出纳”（属于财务会计）
    fireEvent.change(searchInput, { target: { value: '出纳' } })

    await waitFor(() => {
      expect(screen.getByText('财务会计')).toBeInTheDocument()
      expect(screen.queryByText('UI设计师')).not.toBeInTheDocument()
      expect(screen.getByText(/搜索结果 \(1 个身份\)/i)).toBeInTheDocument()
    })
  })
  it('候选目录结构卡片只显示结构名和真实目录树，不显示推荐理由、全周期阶段和契合度百分比', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      // 结构名（虚拟目录名）
      expect(screen.getByText('UI/UX 设计全生命周期模板')).toBeInTheDocument()
      expect(screen.getByText('标准财务会计归档模板')).toBeInTheDocument()
    })

    // 不显示推荐理由与全周期阶段
    expect(screen.queryByText(/推荐理由/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/全周期阶段/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/契合度/i)).not.toBeInTheDocument()

    // 真实目录树节点展开展示：原本平铺的 '01_需求与调研/用户访谈' 解析为目录树层级
    expect(screen.getByText('01_需求与调研')).toBeInTheDocument()
    expect(screen.getByText('用户访谈')).toBeInTheDocument()
    expect(screen.getByText('02_设计资产')).toBeInTheDocument()
    expect(screen.getByText('设计规范')).toBeInTheDocument()
    expect(screen.getByText('03_交付成果')).toBeInTheDocument()
    expect(screen.getByText('高保真原型')).toBeInTheDocument()

    // 不包含原平铺路径字符串作为纯文本
    expect(screen.queryByText('01_需求与调研/用户访谈')).not.toBeInTheDocument()
  })
  it('目录结构卡片正确渲染【资产分类】金色微标与【工作流】灰色微标', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('工作流')).toBeInTheDocument()
      expect(screen.getByText('资产分类')).toBeInTheDocument()
    })
  })

  it('用户勾选身份后在搜索框键入字符应立即清空已选身份，切回双侧独立意图匹配', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI设计师')).toBeInTheDocument()
    })

    // 勾选 UI设计师
    const checkbox = screen.getAllByRole('checkbox')[0]
    fireEvent.click(checkbox)

    await waitFor(() => {
      expect(checkbox).toBeChecked()
    })

    // 在搜索框输入新文字
    const searchInput = screen.getByPlaceholderText(/搜索身份或输入诉求/i)
    fireEvent.change(searchInput, { target: { value: '财务凭证' } })

    // 验证已选身份立即被清空并切回智能推荐态
    await waitFor(() => {
      expect(screen.getByText(/已选身份 \(0\)/i)).toBeInTheDocument()
      expect(screen.getByText(/暂未勾选/i)).toBeInTheDocument()
    })
  })

  it('点击清空搜索按钮可重置输入框并即时发起清空匹配', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI设计师')).toBeInTheDocument()
    })

    const searchInput = screen.getByPlaceholderText(/搜索身份或输入诉求/i)
    fireEvent.change(searchInput, { target: { value: '设计' } })

    // 找到清空按钮并点击
    const closeIcon = await screen.findByText('close')
    fireEvent.click(closeIcon.closest('button')!)

    await waitFor(() => {
      expect(searchInput).toHaveValue('')
    })
  })

  it('后台分析队列新增文件导致 fileIds 变化时，不应自动重新触发匹配刷新目录列表区', async () => {
    const { rerender } = render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[101, 102]}
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI/UX 设计全生命周期模板')).toBeInTheDocument()
    })
    expect(mockMatchPerspectives).toHaveBeenCalledTimes(1)

    // 重置当前语言为默认 zh-CN
    i18nState.activeLanguage = 'zh-CN'

    // 模拟后台分析队列每完成一个文件，父组件传入新的 fileIds 数组
    rerender(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        fileIds={[101, 102, 103]}
        onSelectStructure={mockSelectStructure}
      />
    )

    // 等待超过 300ms 防抖窗口，确认不会自动重新请求刷新
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(mockMatchPerspectives).toHaveBeenCalledTimes(1)

    // 用户主动点击“匹配”按钮时，应携带最新的 fileIds
    fireEvent.click(screen.getByRole('button', { name: /匹配/ }))
    await waitFor(() => {
      expect(mockMatchPerspectives).toHaveBeenCalledTimes(2)
      expect(mockMatchPerspectives).toHaveBeenLastCalledWith({
        workspaceId: 1,
        fileIds: [101, 102, 103],
        naturalLanguagePrompt: '',
        language: 'zh-CN'
      })
    })
  })

  it('切换多语言后应携新 language 重新请求匹配，并按新语言刷新工作流目录树展示', async () => {
    i18nState.activeLanguage = 'zh-CN'
    mockMatchPerspectives.mockImplementation(async (req: { language?: string }) => {
      if (req.language === 'en-US') {
        return {
          recommendedIdentities: mockIdentities,
          recommendedStructures: [
            {
              templateId: 'tpl_ui_design',
              name: 'UI/UX design library',
              templateType: 'workflow',
              targetIdentities: ['ui_designer'],
              paths: ['01-Design-System/01-Tokens', '02-Delivery/01-Specs'],
              score: 0.91,
              rationale: 'Standardized design workflow'
            }
          ]
        }
      }
      return {
        recommendedIdentities: mockIdentities,
        recommendedStructures: mockStructures
      }
    })

    const { rerender } = render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('01_需求与调研')).toBeInTheDocument()
    })

    // 切换语言至 en-US 并触发重渲染
    i18nState.activeLanguage = 'en-US'
    rerender(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(mockMatchPerspectives).toHaveBeenLastCalledWith({
        workspaceId: 1,
        fileIds: [],
        naturalLanguagePrompt: '',
        language: 'en-US'
      })
      expect(screen.getByText('01-Design-System')).toBeInTheDocument()
      expect(screen.getByText('01-Tokens')).toBeInTheDocument()
    })
    expect(screen.queryByText('01_需求与调研')).not.toBeInTheDocument()
    i18nState.activeLanguage = 'zh-CN'
  })

  it('搜索计算期间应保留已有候选结构卡片可继续操作，不得整片卸载卡死', async () => {
    let resolveSearch!: (value: any) => void
    mockMatchPerspectives
      .mockResolvedValueOnce({
        recommendedIdentities: mockIdentities,
        recommendedStructures: mockStructures
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveSearch = resolve
          })
      )

    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('UI/UX 设计全生命周期模板')).toBeInTheDocument()
    })

    const input = screen.getByPlaceholderText(/搜索身份或输入诉求/)
    fireEvent.change(input, { target: { value: '摄影' } })
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })

    // 搜索请求在途期间：旧卡片仍然保留且可交互，同时展示轻量更新指示器而非整区占位
    await waitFor(() => {
      expect(screen.getByTestId('blueprint-updating-indicator')).toBeInTheDocument()
    })
    expect(screen.getByText('UI/UX 设计全生命周期模板')).toBeInTheDocument()
    expect(screen.queryByText('正在协同计算最契合的目录模板...')).not.toBeInTheDocument()

    // 在搜索完成前直接点击卡片按钮依然可响应
    fireEvent.click(screen.getAllByText('使用此结构')[0])
    expect(mockSelectStructure).toHaveBeenCalledTimes(1)

    resolveSearch({
      recommendedIdentities: mockIdentities,
      recommendedStructures: mockStructures
    })
    await waitFor(() => {
      expect(screen.queryByTestId('blueprint-updating-indicator')).not.toBeInTheDocument()
    })
  })

  it('全量模板超过 24 套时默认仅首屏渲染 24 张卡片，点击展开按钮后再展示其余方案', async () => {
    const manyStructures: RecommendedStructureItem[] = Array.from({ length: 30 }, (_, idx) => ({
      templateId: `tpl_${idx + 1}`,
      name: `候选模板_${idx + 1}`,
      templateType: idx % 2 === 0 ? 'classification' : 'workflow',
      targetIdentities: ['ui_designer'],
      paths: [`01_目录_${idx + 1}/子目录`],
      score: 1 - idx * 0.01,
      rationale: ''
    }))

    mockMatchPerspectives.mockResolvedValueOnce({
      recommendedIdentities: mockIdentities,
      allStructures: manyStructures,
      recommendedStructures: manyStructures.slice(0, 12)
    })

    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('候选模板_1')).toBeInTheDocument()
    })
    expect(screen.getByText('候选模板_24')).toBeInTheDocument()
    expect(screen.queryByText('候选模板_25')).not.toBeInTheDocument()

    const loadMoreBtn = screen.getByTestId('blueprint-load-more-btn')
    expect(loadMoreBtn.textContent).toContain('展开其余 6 个方案')

    fireEvent.click(loadMoreBtn)
    expect(screen.getByText('候选模板_30')).toBeInTheDocument()
    expect(screen.queryByTestId('blueprint-load-more-btn')).not.toBeInTheDocument()
  })

  it('点击清空搜索按钮后仅触发一次匹配请求，不再在 300ms 防抖后重复请求', async () => {
    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(mockMatchPerspectives).toHaveBeenCalledTimes(1)
    })

    const searchInput = screen.getByPlaceholderText(/搜索身份或输入诉求/i)
    fireEvent.change(searchInput, { target: { value: '设计' } })

    const closeIcon = await screen.findByText('close')
    fireEvent.click(closeIcon.closest('button')!)

    await waitFor(() => {
      expect(searchInput).toHaveValue('')
      expect(mockMatchPerspectives).toHaveBeenCalledTimes(2)
    })

    await new Promise(resolve => setTimeout(resolve, 400))
    expect(mockMatchPerspectives).toHaveBeenCalledTimes(2)
  })

  it('搜索「长辈」时以该关键词开头的工作流模板应排在更高分数的无关模板之前', async () => {
    const rankedStructures = [
      {
        templateId: 'tpl_unrelated_high',
        name: '通用代码与项目归档',
        templateType: 'classification' as const,
        targetIdentities: ['id_dev'],
        paths: ['01_源码', '02_文档'],
        score: 0.99,
        rationale: '按文件扩展名与标签匹配度极高的无关模板'
      },
      {
        templateId: 'tpl_mention_desc',
        name: '0-6岁婴幼儿成长与育儿档案',
        templateType: 'workflow' as const,
        targetIdentities: ['id_parent'],
        paths: ['01_成长照片', '02_疫苗体检'],
        score: 0.88,
        rationale: '对应长辈端档案的婴幼儿缺口'
      },
      {
        templateId: 'tpl_senior_medical',
        name: '长辈就医与体检记录库',
        templateType: 'workflow' as const,
        targetIdentities: ['id_senior'],
        paths: ['01_体检报告', '02_病历处方'],
        score: 0.35,
        rationale: '适合整理长辈就医与体检记录'
      },
      {
        templateId: 'tpl_senior_life',
        name: '长辈生活档案与家庭回忆录',
        templateType: 'workflow' as const,
        targetIdentities: ['id_senior'],
        paths: ['01_家庭合影', '02_人生故事'],
        score: 0.42,
        rationale: '记录长辈日常生活与家庭回忆'
      }
    ]
    mockMatchPerspectives.mockResolvedValue({
      recommendedIdentities: mockIdentities,
      recommendedStructures: rankedStructures,
      allStructures: rankedStructures
    })

    render(
      <IdentityBlueprintSelectView
        workspaceId={1}
        workspaceDirectoryPath="/test/workspace"
        onSelectStructure={mockSelectStructure}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('通用代码与项目归档')).toBeInTheDocument()
    })

    const searchInput = screen.getByPlaceholderText(/搜索身份或输入诉求/i)
    fireEvent.change(searchInput, { target: { value: '长辈' } })

    await waitFor(() => {
      const headings = screen
        .getAllByRole('heading', { level: 4 })
        .map(el => el.textContent?.trim())
      expect(headings[0]).toBe('长辈生活档案与家庭回忆录')
      expect(headings[1]).toBe('长辈就医与体检记录库')
      expect(headings[2]).toBe('0-6岁婴幼儿成长与育儿档案')
      expect(headings[3]).toBe('通用代码与项目归档')
    })
  })
})
