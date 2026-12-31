import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { ExternalAiGuideView } from '../components/ExternalAiGuideView'
import { openExternalLink } from '../../../../lib/external-link'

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

// Mock openExternalLink
vi.mock('../../../../lib/external-link', () => ({
  openExternalLink: vi.fn()
}))

// Mock toast
vi.mock('../../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn()
  }
}))

describe('ExternalAiGuideView 外部 AI 引导视图组件', () => {
  const mockGeneratePrompt = vi.fn()

  const sampleFiles = [
    { id: 1, name: '项目汇报.docx', originalPath: '/workspace/项目汇报.docx' },
    { id: 2, name: '预算表.xlsx', originalPath: '/workspace/预算表.xlsx' }
  ]

  beforeEach(() => {
    vi.clearAllMocks()

    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: vi.fn().mockResolvedValue(undefined)
      },
      configurable: true
    })

    mockGeneratePrompt.mockResolvedValue(`### 提示词
虚拟目录名称：办公规划
- 办公文件
  - 项目汇报
  - 财务预算`)
    ;(window as any).electronAPI = {
      virtualDirectory: {
        generateExternalDirectoryPlanPrompt: mockGeneratePrompt
      }
    }
  })

  it('应当正确渲染外部 AI 引导页面的标题与文件数量信息', async () => {
    render(<ExternalAiGuideView files={sampleFiles} highFrequencyTags={['文档', '办公']} />)

    expect(screen.getByText('外部 AI 生成目录结构')).toBeDefined()
    expect(screen.getByText(/2.*个待整理文件/)).toBeDefined()

    await waitFor(() => {
      expect(mockGeneratePrompt).toHaveBeenCalled()
    })
  })

  it('挂载后应当自动生成针对当前文件的提示词并显示在文本框中', async () => {
    render(<ExternalAiGuideView files={sampleFiles} highFrequencyTags={['文档', '办公']} />)

    await waitFor(() => {
      expect(mockGeneratePrompt).toHaveBeenCalled()
      expect(screen.getByDisplayValue(/虚拟目录名称：办公规划/)).toBeDefined()
    })
  })

  it('点击【一键复制提示词】按钮应当将提示词写入剪贴板', async () => {
    render(<ExternalAiGuideView files={sampleFiles} highFrequencyTags={['文档', '办公']} />)

    await waitFor(() => {
      expect(screen.getByDisplayValue(/虚拟目录名称：办公规划/)).toBeDefined()
    })

    const copyBtn = screen.getByText('一键复制提示词')
    fireEvent.click(copyBtn)

    await waitFor(() => {
      expect(screen.getByText('已复制')).toBeDefined()
    })

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining('虚拟目录名称：办公规划')
    )
  })

  it('默认展示 6 个常用外部 AI 入口且无厂商前缀，点击「更多服务商」可展开全部并安全打开链接', async () => {
    render(<ExternalAiGuideView files={sampleFiles} highFrequencyTags={['文档', '办公']} />)

    await waitFor(() => {
      expect(mockGeneratePrompt).toHaveBeenCalled()
    })

    // 整理页空间较宽裕，默认展示前 6 个常用服务商（无厂商前缀）
    expect(screen.getByText('豆包')).toBeDefined()
    expect(screen.getByText('DeepSeek')).toBeDefined()
    expect(screen.getByText('ChatGPT')).toBeDefined()
    expect(screen.getByText('Duck.ai')).toBeDefined()
    expect(screen.getByText('Claude')).toBeDefined()
    expect(screen.getByText('Gemini')).toBeDefined()
    expect(screen.queryByText('字节跳动 · 豆包')).toBeNull()
    expect(screen.queryByText('OpenAI · ChatGPT')).toBeNull()
    expect(screen.queryByText('Perplexity')).toBeNull()

    fireEvent.click(screen.getByText('豆包'))
    expect(openExternalLink).toHaveBeenCalledWith('https://www.doubao.com/chat/')

    fireEvent.click(screen.getByText('Claude'))
    expect(openExternalLink).toHaveBeenCalledWith('https://claude.ai/')

    // 展开更多后可见 Perplexity、Kimi、千问、元宝
    const moreBtn = screen.getByTestId('external-ai-more-providers-btn')
    fireEvent.click(moreBtn)
    expect(screen.getByText('Perplexity')).toBeDefined()
    expect(screen.getByText('Kimi')).toBeDefined()
    expect(screen.getByText('千问')).toBeDefined()
    expect(screen.getByText('元宝')).toBeDefined()

    fireEvent.click(screen.getByText('Perplexity'))
    expect(openExternalLink).toHaveBeenCalledWith('https://www.perplexity.ai/')

    // 再次点击可收起
    fireEvent.click(moreBtn)
    expect(screen.queryByText('Perplexity')).toBeNull()
  })

  it('脱敏勾选默认关闭且包含抽样文件名，勾选后应移除文件名并传递 anonymize: true', async () => {
    render(<ExternalAiGuideView files={sampleFiles} highFrequencyTags={['文档', '办公']} />)

    await waitFor(() => {
      expect(mockGeneratePrompt).toHaveBeenCalledTimes(1)
    })

    const checkbox = screen.getByTestId('external-ai-anonymize-checkbox') as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    expect(mockGeneratePrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({
        anonymize: false,
        fileStructurePreview: expect.stringContaining('项目汇报.docx')
      })
    )

    fireEvent.click(checkbox)

    await waitFor(() => {
      expect(mockGeneratePrompt).toHaveBeenCalledTimes(2)
    })

    expect(checkbox.checked).toBe(true)
    expect(mockGeneratePrompt).toHaveBeenLastCalledWith(
      expect.objectContaining({
        anonymize: true,
        fileStructurePreview: ''
      })
    )
  })

  it('应当按左 1 → 右上 2 → 右下 3 渲染三步引导布局，点击第 3 步按钮触发 onNextStep', async () => {
    const onNextStep = vi.fn()
    render(
      <ExternalAiGuideView
        files={sampleFiles}
        highFrequencyTags={['文档', '办公']}
        onNextStep={onNextStep}
      />
    )

    await waitFor(() => {
      expect(screen.getByDisplayValue(/虚拟目录名称：办公规划/)).toBeDefined()
    })

    const step1 = screen.getByTestId('external-ai-step-1')
    const step2 = screen.getByTestId('external-ai-step-2')
    const step3 = screen.getByTestId('external-ai-step-3')

    expect(step1.contains(screen.getByTestId('external-ai-copy-btn'))).toBe(true)
    expect(step1.contains(screen.getByTestId('external-ai-anonymize-checkbox'))).toBe(true)
    expect(step2.contains(screen.getByText('豆包'))).toBe(true)
    expect(step2.contains(screen.getByText('ChatGPT'))).toBe(true)

    const nextBtn = screen.getByTestId('external-ai-next-step-btn') as HTMLButtonElement
    expect(step3.contains(nextBtn)).toBe(true)
    expect(nextBtn.textContent).toContain('外部 AI 已生成目录结构，下一步')
    expect(nextBtn.disabled).toBe(false)

    // 验证 DOM 顺序：第 1 步 -> 第 2 步 -> 第 3 步
    expect(step1.compareDocumentPosition(step2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(step2.compareDocumentPosition(step3) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(nextBtn)
    expect(onNextStep).toHaveBeenCalledTimes(1)
  })

  it('生成提示词后应上报 onPromptChange，且 highlightStep2Seq 递增时应滚动高亮聚焦第 2 步并平滑淡去', async () => {
    const onPromptChange = vi.fn()
    const onStep2HighlightComplete = vi.fn()
    const stableTags = ['文档', '办公']

    const { rerender } = render(
      <ExternalAiGuideView
        files={sampleFiles}
        highFrequencyTags={stableTags}
        onPromptChange={onPromptChange}
        highlightStep2Seq={0}
        onStep2HighlightComplete={onStep2HighlightComplete}
      />
    )

    await waitFor(() => {
      expect(onPromptChange).toHaveBeenCalledWith(expect.stringContaining('虚拟目录名称：办公规划'))
    })

    const step2 = screen.getByTestId('external-ai-step-2')
    const scrollSpy = vi.fn()
    const focusSpy = vi.fn()
    step2.scrollIntoView = scrollSpy
    step2.focus = focusSpy

    vi.useFakeTimers()
    try {
      rerender(
        <ExternalAiGuideView
          files={sampleFiles}
          highFrequencyTags={stableTags}
          onPromptChange={onPromptChange}
          highlightStep2Seq={1}
          onStep2HighlightComplete={onStep2HighlightComplete}
        />
      )

      act(() => {
        vi.advanceTimersByTime(32)
      })

      expect(scrollSpy).toHaveBeenCalled()
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
      expect(step2.classList.contains('ring-2')).toBe(true)
      expect(step2.classList.contains('ring-primary/70')).toBe(true)
      expect(step2.classList.contains('focus-highlight-flash')).toBe(true)

      act(() => {
        vi.advanceTimersByTime(1800)
      })
      expect(step2.classList.contains('ring-2')).toBe(false)
      expect(step2.classList.contains('focus-highlight-flash')).toBe(false)

      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(step2.classList.contains('transition-all')).toBe(false)
      expect(onStep2HighlightComplete).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
