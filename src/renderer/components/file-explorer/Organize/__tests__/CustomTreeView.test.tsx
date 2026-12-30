import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { CustomTreeView } from '../components/CustomTreeView'
import type { CustomTreeViewHandle } from '../components/CustomTreeView'
import { toast } from '../../../common/Toast'
import { parseStrategyToTree, isUnclassifiedNodeName } from '../utils/helpers'
import desktopRendererParagraphs from '@firefly/i18n-content/languages/paragraphs/desktop-renderer.index'

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    activeLanguage: 'zh-CN',
    t: (s: string) => s
  })
}))

// Mock 语言包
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

vi.mock('../../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn()
  }
}))

describe('CustomTreeView 自定义目录树 Stage 组件', () => {
  const mockOnBack = vi.fn()
  const mockOnSubmit = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  it('应当正确渲染自定义目录树双栏界面与默认示例', () => {
    render(
      <CustomTreeView
        onBack={mockOnBack}
        onSubmit={mockOnSubmit}
        workspaceDirectoryPath="/path/to/my-workspace"
      />
    )

    expect(screen.getByText('自定义目录树')).toBeDefined()
    expect(screen.getByText('实时目录树预览')).toBeDefined()
    // 主操作按钮已统一迁至面包屑栏右侧，视图内不得再渲染「下一步」与「取消」
    expect(screen.queryByText('下一步：微调目录结构')).toBeNull()
    expect(screen.queryByText('取消')).toBeNull()
  })

  it('外部 AI 模式下应当展示外部 AI 标题与相应占位提示', () => {
    render(
      <CustomTreeView
        isExternalAi={true}
        onBack={mockOnBack}
        onSubmit={mockOnSubmit}
        workspaceDirectoryPath="/path/to/my-workspace"
      />
    )

    expect(screen.getByText('导入外部 AI 生成的目录结构')).toBeDefined()
    expect(screen.getByText('外部AI生成')).toBeDefined()
  })

  it('当文本内容为空时应当上报不可提交态（驱动面包屑栏按钮禁用）', () => {
    const mockCanSubmitChange = vi.fn()
    render(
      <CustomTreeView
        isExternalAi={true}
        initialStrategy=""
        onBack={mockOnBack}
        onSubmit={mockOnSubmit}
        onCanSubmitChange={mockCanSubmitChange}
      />
    )

    expect(mockCanSubmitChange).toHaveBeenLastCalledWith(false)
  })

  it('输入 Markdown 目录树后应当实时解析并支持经句柄提交', async () => {
    const ref = React.createRef<CustomTreeViewHandle>()
    render(
      <CustomTreeView
        ref={ref}
        onBack={mockOnBack}
        onSubmit={mockOnSubmit}
        workspaceDirectoryPath="/path/to/my-workspace"
      />
    )

    // 等待异步段落加载并解析出真实目录树后再经句柄提交
    await waitFor(() => {
      expect(screen.getByText('办公文档')).toBeDefined()
    })
    expect(ref.current).not.toBeNull()

    await act(async () => {
      ref.current?.submit()
    })

    expect(mockOnSubmit).toHaveBeenCalled()
    const [calledName, calledStrategy, calledTree] = mockOnSubmit.mock.calls[0]
    expect(calledName).toBeDefined()
    expect(calledStrategy).toContain('办公文档')
    expect(Array.isArray(calledTree)).toBe(true)
    expect(calledTree.length).toBeGreaterThan(0)
    expect(calledTree[0].name).toBe('办公文档')
    expect(calledTree[0].subdirectories.length).toBe(4)
  })

  it('首行包含【虚拟目录名称：xxxx】时应当自动提取并填入目录名', async () => {
    const ref = React.createRef<CustomTreeViewHandle>()
    render(
      <CustomTreeView
        ref={ref}
        initialStrategy={`虚拟目录名称：研发项目综合方案\n- 源码\n- 文档`}
        onBack={mockOnBack}
        onSubmit={mockOnSubmit}
      />
    )

    await act(async () => {
      ref.current?.submit()
    })

    expect(mockOnSubmit).toHaveBeenCalled()
    const [calledName] = mockOnSubmit.mock.calls[0]
    expect(calledName).toBe('研发项目综合方案')
  })

  it('解析出有效目录树后应当上报可提交态（驱动面包屑栏按钮可用）', async () => {
    const mockCanSubmitChange = vi.fn()
    render(
      <CustomTreeView
        onBack={mockOnBack}
        onSubmit={mockOnSubmit}
        workspaceDirectoryPath="/path/to/my-workspace"
        onCanSubmitChange={mockCanSubmitChange}
      />
    )

    await waitFor(() => {
      expect(mockCanSubmitChange).toHaveBeenLastCalledWith(true)
    })
  })

  it('主操作与返回按钮已迁至面包屑栏，视图内不再渲染旧版返回模式选择按钮', () => {
    render(<CustomTreeView onBack={mockOnBack} onSubmit={mockOnSubmit} />)

    expect(screen.queryByText('返回模式选择')).toBeNull()
  })

  it('应当能够从 localStorage 恢复缓存的目录名称和策略草稿', () => {
    const wsPath = '/path/to/my-workspace'
    localStorage.setItem(`organize_custom_name_${wsPath}`, '缓存的草稿方案')
    localStorage.setItem(`organize_custom_strategy_${wsPath}`, '- 缓存目录1\n- 缓存目录2')

    render(
      <CustomTreeView onBack={mockOnBack} onSubmit={mockOnSubmit} workspaceDirectoryPath={wsPath} />
    )

    const input = screen.getByPlaceholderText(
      '例：办公文员视角、行政综合、研发项目'
    ) as HTMLInputElement
    expect(input.value).toBe('缓存的草稿方案')
    expect(screen.getByText('缓存目录1')).toBeDefined()
  })

  it('点击清空时应当同步清除 localStorage 缓存', () => {
    const wsPath = '/path/to/my-workspace'
    localStorage.setItem(`organize_custom_name_${wsPath}`, '待清空方案')
    localStorage.setItem(`organize_custom_strategy_${wsPath}`, '- 待清空目录')

    render(
      <CustomTreeView onBack={mockOnBack} onSubmit={mockOnSubmit} workspaceDirectoryPath={wsPath} />
    )

    fireEvent.click(screen.getByText('清空'))

    expect(localStorage.getItem(`organize_custom_name_${wsPath}`)).toBeNull()
    expect(localStorage.getItem(`organize_custom_strategy_${wsPath}`)).toBeNull()
  })

  it('全 10 种语言的默认整理策略与占位符段落均须保留多行缩进且可正确解析为多级目录树', async () => {
    const locales = Object.keys(desktopRendererParagraphs) as Array<
      keyof typeof desktopRendererParagraphs
    >
    expect(locales.length).toBeGreaterThanOrEqual(10)

    const collectAllNames = (nodes: any[]): string[] =>
      nodes.flatMap(n => [n.name, ...collectAllNames(n.subdirectories || [])])

    for (const locale of locales) {
      const bundle = desktopRendererParagraphs[locale]

      // 1. organize-office-strategy: 1 根 + 4 二级 + 12 三级 = 17 个目录，严禁出现未归类节点
      const officeMod = await bundle['organize-office-strategy']()
      const officeTree = parseStrategyToTree(officeMod.default.trim())
      expect(officeTree, `office strategy failed to parse for ${locale}`).not.toBeNull()
      const officeNames = collectAllNames(officeTree!)
      expect(officeNames.length, `office dir count mismatch for ${locale}`).toBe(17)
      expect(
        officeNames.some(name => isUnclassifiedNodeName(name)),
        `office strategy produced unclassified node for ${locale}: ${officeNames.join(', ')}`
      ).toBe(false)
      expect(officeTree!.length, `office root count for ${locale}`).toBe(1)
      expect(officeTree![0].subdirectories.length, `office L2 count for ${locale}`).toBe(4)
      expect(
        officeTree![0].subdirectories[0].subdirectories.length,
        `office L3 count for ${locale}`
      ).toBe(3)

      // 2. organize-designer-strategy: 1 根 + 5 二级 + 15 三级 = 21 个目录，严禁出现未归类节点
      const designerMod = await bundle['organize-designer-strategy']()
      const designerTree = parseStrategyToTree(designerMod.default.trim())
      expect(designerTree, `designer strategy failed to parse for ${locale}`).not.toBeNull()
      const designerNames = collectAllNames(designerTree!)
      expect(designerNames.length, `designer dir count mismatch for ${locale}`).toBe(21)
      expect(
        designerNames.some(name => isUnclassifiedNodeName(name)),
        `designer strategy produced unclassified node for ${locale}: ${designerNames.join(', ')}`
      ).toBe(false)
      expect(designerTree!.length, `designer root count for ${locale}`).toBe(1)
      expect(designerTree![0].subdirectories.length, `designer L2 count for ${locale}`).toBe(5)
      expect(
        designerTree![0].subdirectories[0].subdirectories.length,
        `designer L3 count for ${locale}`
      ).toBe(3)

      // 3. 两个自定义目录树占位符均须保留多行 Markdown 列表结构（4 行）
      for (const phId of [
        'custom-tree-external-ai-placeholder',
        'custom-tree-manual-placeholder'
      ] as const) {
        const phMod = await bundle[phId]()
        const lines = phMod.default
          .trim()
          .split('\n')
          .filter(l => l.trim())
        expect(lines.length, `${phId} collapsed lines for ${locale}`).toBe(4)
        expect(lines[1].startsWith('- '), `${phId} L1 list marker for ${locale}`).toBe(true)
        expect(lines[2].startsWith('  - '), `${phId} L2 indent marker for ${locale}`).toBe(true)
      }
    }
  })

  it('parseStrategyToTree 应当过滤多词句号导语但保留合法缩写与版本号根目录名', () => {
    const withSentenceIntro = parseStrategyToTree(
      'Organize files by project.\n- Alpha\n  - Docs\n- Beta'
    )
    expect(withSentenceIntro?.map(n => n.name)).toEqual(['Alpha', 'Beta'])

    const withAbbrevRoot = parseStrategyToTree('Dept.\n  - HR\n  - Finance')
    expect(withAbbrevRoot?.length).toBe(1)
    expect(withAbbrevRoot?.[0].name).toBe('Dept')
    expect(withAbbrevRoot?.[0].subdirectories.map(n => n.name)).toEqual(['HR', 'Finance'])

    const withVersionRoot = parseStrategyToTree('Misc.\n  - Notes\n  - Archive')
    expect(withVersionRoot?.length).toBe(1)
    expect(withVersionRoot?.[0].name).toBe('Misc')
    expect(withVersionRoot?.[0].subdirectories.map(n => n.name)).toEqual(['Notes', 'Archive'])
  })

  it('localStorage 中存在已损坏的全未归类折叠草稿时应当自动清理并回退默认示例', async () => {
    const wsPath = '/path/to/corrupted-ws'
    localStorage.setItem(
      `organize_custom_strategy_${wsPath}`,
      'From an office clerk perspective organize documents according to the following directory\n  structure: - Office Documents - Administration & HR - Attendance Records - Leave Approvals'
    )

    render(
      <CustomTreeView onBack={mockOnBack} onSubmit={mockOnSubmit} workspaceDirectoryPath={wsPath} />
    )

    await waitFor(() => {
      expect(screen.getByText('办公文档')).toBeDefined()
    })
    expect(localStorage.getItem(`organize_custom_strategy_${wsPath}`)).toBeNull()
  })

  it('外部 AI 模式下误粘贴第 1 步提示词时应拦截写入、弹出 toast 引导并回调 onPastedPromptDetected', () => {
    const onPastedPromptDetected = vi.fn()
    const step1Prompt = '### 目录规划提示词\n请根据以下文件列表生成 Markdown 目录树'

    render(
      <CustomTreeView
        isExternalAi={true}
        knownExternalPrompts={[step1Prompt]}
        onPastedPromptDetected={onPastedPromptDetected}
        onBack={mockOnBack}
        onSubmit={mockOnSubmit}
      />
    )

    const textareas = document.querySelectorAll('textarea')
    expect(textareas.length).toBe(1)
    const strategyTextarea = textareas[0] as HTMLTextAreaElement

    // 1. 模拟 paste 事件（带 CRLF 换行）
    fireEvent.paste(strategyTextarea, {
      clipboardData: {
        getData: () => `${step1Prompt.replace(/\n/g, '\r\n')}\n`
      }
    })
    expect(strategyTextarea.value).toBe('')
    expect(toast.warning).toHaveBeenCalledWith(
      expect.stringContaining('第 2 步'),
      5000,
      'external-ai-step2-paste-guard'
    )
    expect(onPastedPromptDetected).toHaveBeenCalledTimes(1)

    // 2. 模拟 onChange 兜底直接写入第 1 步提示词
    fireEvent.change(strategyTextarea, { target: { value: step1Prompt } })
    expect(strategyTextarea.value).toBe('')
    expect(onPastedPromptDetected).toHaveBeenCalledTimes(2)

    // 3. 粘贴外部 AI 正常返回的 Markdown 目录树应正常解析
    fireEvent.change(strategyTextarea, {
      target: { value: '虚拟目录名称：财务归档\n- 合同\n- 发票' }
    })
    expect(strategyTextarea.value).toContain('- 合同')
    expect(screen.getByText('合同')).toBeDefined()
    expect(onPastedPromptDetected).toHaveBeenCalledTimes(2)
  })
})
