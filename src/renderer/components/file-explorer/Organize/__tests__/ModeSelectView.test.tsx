import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent } from '@testing-library/react'
import { ModeSelectView } from '../components/ModeSelectView'
import { useSettingsStore } from '../../../../stores/settings-store'
import { toast } from '../../../common/Toast'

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

// Mock toast
vi.mock('../../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn()
  }
}))

describe('ModeSelectView 3+2/3 结构化网格与高级 AI 门禁', () => {
  const mockOnSelectMode = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    useSettingsStore.setState({
      config: {
        aiServiceMode: 'local'
      } as any
    })
  })

  it('应当正确渲染 5 种整理模式卡片，并将外部AI、身份蓝图与智能聚类置于三列主打推荐区', () => {
    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    const recommendedGrid = screen.getByTestId('recommended-modes-grid')
    const otherGrid = screen.getByTestId('other-modes-grid')

    expect(recommendedGrid.className).toContain('md:grid-cols-3')
    expect(recommendedGrid.textContent).toContain('外部AI生成目录结构')
    expect(recommendedGrid.textContent).toContain('推荐 · 零硬件门槛')
    expect(recommendedGrid.textContent).toContain('身份蓝图')
    expect(recommendedGrid.textContent).toContain('推荐 · 角色模板')
    expect(recommendedGrid.textContent).toContain('智能聚类')
    expect(recommendedGrid.textContent).toContain('推荐 · 秒级归类')
    expect(screen.getAllByText('立即开始')).toHaveLength(3)
    expect(screen.getByText('更多整理方式')).toBeDefined()

    expect(otherGrid.className).toContain('md:grid-cols-2')
    expect(otherGrid.textContent).toContain('由文件推导目录树')
    expect(otherGrid.textContent).toContain('自定义目录树')
    expect(otherGrid.textContent).not.toContain('外部AI生成目录结构')
    expect(otherGrid.textContent).not.toContain('身份蓝图')
    expect(otherGrid.textContent).not.toContain('智能聚类')
  })

  it('点击【身份蓝图】应当触发 identity-blueprint 回调', () => {
    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    fireEvent.click(screen.getByText('身份蓝图'))
    expect(mockOnSelectMode).toHaveBeenCalledWith('identity-blueprint')
  })

  it('点击【外部AI生成目录结构】应当触发 external-ai 模式回调', () => {
    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    fireEvent.click(screen.getByText('外部AI生成目录结构'))
    expect(mockOnSelectMode).toHaveBeenCalledWith('external-ai')
  })

  it('点击【智能聚类】应当触发 smart-clustering 回调', () => {
    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    fireEvent.click(screen.getByText('智能聚类'))
    expect(mockOnSelectMode).toHaveBeenCalledWith('smart-clustering')
  })

  it('高级 AI 引擎就绪时，点击【由文件推导目录树】应当正常触发 fine-organize 回调并显示高中生模型建议', () => {
    useSettingsStore.setState({
      config: {
        aiServiceMode: 'local'
      } as any
    })

    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    expect(screen.getByText(/建议使用“高中生”级别以上的模型才能获取较好效果/)).toBeDefined()
    fireEvent.click(screen.getByText('由文件推导目录树'))
    expect(mockOnSelectMode).toHaveBeenCalledWith('fine-organize')
  })

  it('高级 AI 引擎禁用时，由文件推导目录树卡片应当显示锁定标签，点击弹出 Toast 提示', () => {
    useSettingsStore.setState({
      config: {
        aiServiceMode: 'disabled'
      } as any
    })

    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    expect(screen.getByText('需开启生成式引擎')).toBeDefined()
    fireEvent.click(screen.getByText('由文件推导目录树'))
    expect(mockOnSelectMode).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith(
      expect.stringContaining('由文件推导目录树需要生成式引擎支持')
    )
  })

  it('点击【自定义目录树】应当触发 custom-tree 模式回调', () => {
    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    fireEvent.click(screen.getByText('自定义目录树'))
    expect(mockOnSelectMode).toHaveBeenCalledWith('custom-tree')
  })

  it('键盘 Enter / Space 应当能够触发主推卡片回调', () => {
    render(<ModeSelectView onSelectMode={mockOnSelectMode} />)

    fireEvent.keyDown(screen.getByTestId('mode-card-external-ai'), { key: 'Enter' })
    expect(mockOnSelectMode).toHaveBeenCalledWith('external-ai')

    fireEvent.keyDown(screen.getByTestId('mode-card-identity-blueprint'), { key: 'Enter' })
    expect(mockOnSelectMode).toHaveBeenCalledWith('identity-blueprint')

    fireEvent.keyDown(screen.getByTestId('mode-card-smart-clustering'), { key: ' ' })
    expect(mockOnSelectMode).toHaveBeenCalledWith('smart-clustering')
  })

  it('未绑定工作流时，不得展示【工作流预置目录树】模式卡片', () => {
    render(<ModeSelectView onSelectMode={mockOnSelectMode} boundWorkflow={null} />)

    expect(screen.queryByText('工作流预置目录树')).toBeNull()
    expect(screen.getByTestId('other-modes-grid').className).toContain('md:grid-cols-2')
  })

  it('已绑定工作流时，应当在次选区展示【工作流预置目录树】模式卡片（三列布局），点击触发 workflow-preset 回调', () => {
    const mockBoundWorkflow = {
      id: 'builtin.workflow.photography-raw',
      name: '专业摄影底片管理',
      preset_directory_tree: [
        {
          name: '01_精选RAW',
          children: [{ name: '风景' }]
        }
      ]
    }

    render(<ModeSelectView onSelectMode={mockOnSelectMode} boundWorkflow={mockBoundWorkflow} />)

    const otherGrid = screen.getByTestId('other-modes-grid')
    expect(otherGrid.className).toContain('md:grid-cols-3')
    expect(otherGrid.textContent).toContain('工作流预置目录树')
    expect(screen.getByTestId('mode-card-workflow-preset')).toBeDefined()
    expect(screen.getByText('专业摄影底片管理')).toBeDefined()

    fireEvent.click(screen.getByText('工作流预置目录树'))
    expect(mockOnSelectMode).toHaveBeenCalledWith('workflow-preset')
  })

  it('文件数 <= 温和提示阈值（如 10,000）时，不得展示大规模整理提示横幅', () => {
    render(
      <ModeSelectView
        onSelectMode={mockOnSelectMode}
        totalFileCount={10000}
        hintThreshold={10000}
      />
    )

    expect(screen.queryByTestId('large-scale-organize-hint-banner')).toBeNull()
  })

  it('文件数 > 温和提示阈值（如 15,000）时，展示可关闭的非阻断温和提示横幅且不阻塞模式卡片点击', () => {
    const onGoToFilter = vi.fn()
    render(
      <ModeSelectView
        onSelectMode={mockOnSelectMode}
        totalFileCount={15000}
        hintThreshold={10000}
        onGoToFilterFiles={onGoToFilter}
      />
    )

    const banner = screen.getByTestId('large-scale-organize-hint-banner')
    expect(banner.textContent).toContain(
      '当前共 15,000 个文件，系统将自动分批整理，过程中可随时停止'
    )

    // 筛选链接可用
    fireEvent.click(screen.getByText('前往筛选部分文件'))
    expect(onGoToFilter).toHaveBeenCalledTimes(1)

    // 模式卡片可正常点击，不被横幅阻断
    fireEvent.click(screen.getByText('智能聚类'))
    expect(mockOnSelectMode).toHaveBeenCalledWith('smart-clustering')
  })
})
