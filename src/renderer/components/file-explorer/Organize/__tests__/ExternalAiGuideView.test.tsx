import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import {
  ExternalAiGuideView,
  type ExternalAiGuideViewHandle
} from '../components/ExternalAiGuideView'
import { openExternalLink } from '../../../../lib/external-link'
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

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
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
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../../hooks/useI18nParagraph', () => ({
  useI18nParagraph: () => ''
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
    info: vi.fn(),
    warning: vi.fn()
  }
}))

describe('ExternalAiGuideView 外部 AI 4 步引导视图组件', () => {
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

  it('应当正确渲染标题、文件数量信息与 4 步 Stepper，并自动生成提示词', async () => {
    const onPromptReadyChange = vi.fn()
    render(
      <ExternalAiGuideView
        files={sampleFiles}
        highFrequencyTags={['文档', '办公']}
        onPromptReadyChange={onPromptReadyChange}
      />
    )

    expect(screen.getByText('外部 AI 生成目录结构')).toBeDefined()
    expect(screen.getByText(/2.*个待整理文件/)).toBeDefined()
    expect(screen.getByTestId('external-ai-wizard-stepper')).toBeDefined()
    expect(screen.getByTestId('external-ai-step-1')).toBeDefined()

    await waitFor(() => {
      expect(mockGeneratePrompt).toHaveBeenCalled()
      expect(screen.getByDisplayValue(/虚拟目录名称：办公规划/)).toBeDefined()
      expect(onPromptReadyChange).toHaveBeenLastCalledWith(true)
    })
  })

  it('调用 ref.copyPromptAndNext 应当复制提示词并自动进入第 2 步', async () => {
    const ref = React.createRef<ExternalAiGuideViewHandle>()
    render(
      <ExternalAiGuideView ref={ref} files={sampleFiles} highFrequencyTags={['文档', '办公']} />
    )

    await waitFor(() => {
      expect(screen.getByDisplayValue(/虚拟目录名称：办公规划/)).toBeDefined()
    })

    await act(async () => {
      await ref.current?.copyPromptAndNext()
    })

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      expect.stringContaining('虚拟目录名称：办公规划')
    )
    expect(screen.getByTestId('external-ai-step-2')).toBeDefined()
  })

  it('第 2 步直接展示全部外部 AI 入口，点击任意外部 AI 弹出网页并自动进入第 3 步骨架屏演示', async () => {
    render(<ExternalAiGuideView files={sampleFiles} highFrequencyTags={['文档', '办公']} />)

    await waitFor(() => {
      expect(mockGeneratePrompt).toHaveBeenCalled()
    })

    // 切到第 2 步
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-2'))
    expect(screen.getByTestId('external-ai-step-2')).toBeDefined()

    expect(screen.getByText('千问')).toBeDefined()
    expect(screen.getByText('秘塔 AI')).toBeDefined()
    expect(screen.getByText('纳米 AI')).toBeDefined()
    expect(screen.getByText('智谱 Z.ai')).toBeDefined()
    expect(screen.getByText('豆包')).toBeDefined()
    expect(screen.getByText('DeepSeek')).toBeDefined()
    expect(screen.getByText('ChatGPT')).toBeDefined()
    expect(screen.getByText('Duck.ai')).toBeDefined()
    expect(screen.getByText('Copilot')).toBeDefined()
    expect(screen.getByText('Grok')).toBeDefined()
    expect(screen.getByText('Claude')).toBeDefined()
    expect(screen.getByText('Gemini')).toBeDefined()
    expect(screen.getByText('Perplexity')).toBeDefined()
    expect(screen.getByText('Kimi')).toBeDefined()
    expect(screen.getByText('元宝')).toBeDefined()
    expect(screen.queryByTestId('external-ai-more-providers-btn')).toBeNull()

    // 点击豆包：打开网页并自动进入第 3 步骨架屏演示
    fireEvent.click(screen.getByText('豆包'))
    expect(openExternalLink).toHaveBeenCalledWith('https://www.doubao.com/chat/')
    const step3 = screen.getByTestId('external-ai-step-3')
    expect(step3.contains(screen.getByTestId('external-ai-paste-demo-skeleton'))).toBe(true)
    expect(step3.textContent).toContain('豆包')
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

  it('第 4 步内嵌目录树粘贴输入：误贴第 1 步提示词时自动切回第 2 步高亮，粘贴有效结果后 ref.submitTree 可提交', async () => {
    const ref = React.createRef<ExternalAiGuideViewHandle>()
    const onSubmitTree = vi.fn()
    const onCanSubmitTreeChange = vi.fn()

    render(
      <ExternalAiGuideView
        ref={ref}
        files={sampleFiles}
        highFrequencyTags={['文档', '办公']}
        onCanSubmitTreeChange={onCanSubmitTreeChange}
        onSubmitTree={onSubmitTree}
      />
    )

    await waitFor(() => {
      expect(screen.getByDisplayValue(/虚拟目录名称：办公规划/)).toBeDefined()
    })
    const promptText = (screen.getByTestId('external-ai-prompt-textarea') as HTMLTextAreaElement)
      .value

    // 进入第 4 步
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-4'))
    const textarea = screen.getByTestId('custom-tree-strategy-textarea') as HTMLTextAreaElement
    expect(textarea).toBeDefined()

    // 误贴第 1 步提示词（onPaste 拦截）-> 弹带去重 ID 的警告并自动切回第 2 步
    fireEvent.paste(textarea, {
      clipboardData: {
        getData: () => promptText
      }
    })
    expect(toast.warning).toHaveBeenCalledWith(
      expect.any(String),
      5000,
      'external-ai-step2-paste-guard'
    )
    expect(screen.getByTestId('external-ai-step-2')).toBeDefined()

    // 再次进入第 4 步，测试 onChange 兜底误贴拦截路径
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-4'))
    const textareaOnChange = screen.getByTestId(
      'custom-tree-strategy-textarea'
    ) as HTMLTextAreaElement
    fireEvent.change(textareaOnChange, {
      target: {
        value: promptText
      }
    })
    expect(screen.getByTestId('external-ai-step-2')).toBeDefined()

    // 再次进入第 4 步并粘贴合法目录树
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-4'))
    const textareaValid = screen.getByTestId('custom-tree-strategy-textarea') as HTMLTextAreaElement
    fireEvent.change(textareaValid, {
      target: {
        value: '虚拟目录名称：我的项目归档\n- 项目文档\n  - 汇报\n- 财务数据'
      }
    })

    await waitFor(() => {
      expect(onCanSubmitTreeChange).toHaveBeenLastCalledWith(true)
    })

    act(() => {
      ref.current?.submitTree()
    })

    expect(onSubmitTree).toHaveBeenCalledWith(
      '我的项目归档',
      expect.stringContaining('- 项目文档'),
      expect.any(Array)
    )
  })
})
