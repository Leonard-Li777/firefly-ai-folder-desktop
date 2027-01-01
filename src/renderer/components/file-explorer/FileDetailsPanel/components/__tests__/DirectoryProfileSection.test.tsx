// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { toast } from '../../../../common/Toast'

const mockUpdateDirectoryContextAnalysis = vi.fn().mockResolvedValue(undefined)
const mockGetDirectoryProfileView = vi.fn()
const mockGetEffectiveDirectoryConfig = vi.fn().mockResolvedValue(null)
const mockCountTargets = vi.fn().mockResolvedValue(3)
const mockOpenSettings = vi.fn()

;(window as any).electronAPI = {
  utils: {
    isPathEqual: (a: string, b: string) => a === b,
    normalizePath: (p: string) => p
  },
  updateDirectoryContextAnalysis: mockUpdateDirectoryContextAnalysis,
  getDirectoryProfileView: mockGetDirectoryProfileView,
  getEffectiveDirectoryConfig: mockGetEffectiveDirectoryConfig,
  countDirectoryNamingTemplateTargets: mockCountTargets,
  onDirectoryProfileUpdated: vi.fn(() => () => {}),
  onDirectoryContextUpdated: vi.fn(() => () => {})
}

vi.mock('@app/languages', () => ({
  t: (str: string, params?: Record<string, any>) => {
    if (!params) return str
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
  },
  getLanguage: () => 'zh-CN',
  default: {}
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({
    t: (str: string, params?: Record<string, any>) => {
      if (!params) return str
      return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{${k}}`, String(v)), str)
    },
    activeLanguage: 'zh-CN'
  })
}))

vi.mock('../../../../common/Toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn()
  }
}))

vi.mock('../../../../common/PersistentTooltip', () => ({
  PersistentTooltip: ({
    id,
    mode,
    step,
    content,
    duration,
    children
  }: {
    id: string
    mode?: 'bubble' | 'badge'
    step?: number
    content?: string
    duration?: number
    children: React.ReactNode
  }) => (
    <div
      data-testid={`persistent-tooltip-${id}`}
      data-mode={mode ?? 'bubble'}
      data-step={step !== undefined ? String(step) : undefined}
      data-content={content}
      data-duration={duration !== undefined ? String(duration) : undefined}
    >
      {children}
    </div>
  )
}))

vi.mock('../../../../../stores/settings-store', () => ({
  useSettingsStore: (selector: (s: any) => any) =>
    selector({
      getConfigValue: () => 'quick_name',
      openSettings: mockOpenSettings
    })
}))

import { SettingsCategory } from '@firefly/types'
import { useConfigStore } from '../../../../../stores/config-store'
import { DirectoryProfileSection } from '../DirectoryProfileSection'
import { DirectoryPolicyEditorSection } from '../DirectoryPolicyEditorSection'
import { DirectoryPolicyImportModal } from '../DirectoryPolicyImportModal'
import { DetailsCardMetrics } from '../../cards/DetailsCardMetrics'

describe('Ticket 04: 属性面板四模块、五态 UX 与双通道规则弹窗', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetEffectiveDirectoryConfig.mockResolvedValue(null)
  })

  it('DetailsCardMetrics 在 isDirMode && !analysisResult 下直接挂载 1 张目录画像卡，无重复静态目录属性卡', async () => {
    mockGetDirectoryProfileView.mockImplementation(async (dirPath: string, requestId: string) => ({
      requestId,
      profileEpoch: 1,
      directoryPath: dirPath,
      view: {
        directoryPath: dirPath,
        phase: 'cold_start',
        dataSource: 'probe',
        isSampled: true,
        probeIncomplete: true,
        totalFileCount: 0,
        analyzedFileCount: 0,
        fileTypeDistribution: {},
        topTags: [],
        updatedAt: '2026-12-05T00:00:00Z'
      }
    }))

    mockGetEffectiveDirectoryConfig.mockResolvedValue({
      directoryPath: 'D:\\ws\\sub',
      fileTypeDistribution: {},
      namingPattern: '[项目]内容描述',
      inheritMode: { namingPattern: 'inherit' },
      inheritedFrom: { namingPattern: 'D:\\ws' }
    })

    render(
      <MemoryRouter>
        <DetailsCardMetrics
          item={{ path: 'D:\\ws\\sub', name: 'sub', isDirectory: true }}
          analysisResult={null}
          isDirectory={true}
          showDirectory={true}
          availableTabs={[]}
          activeTab=""
          setActiveTab={() => {}}
          formatDate={() => '2026-12-05'}
          getTagColor={() => ''}
          refreshAnalysis={() => {}}
          workspaceDirectoryPath="D:\\ws"
          isDirAnalysis={() => false}
        />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByTestId('directory-profile-cold_start')).toBeDefined()
    })
    // 无重复静态「目录属性」兜底卡
    expect(screen.queryByText('目录属性')).toBeNull()
    // 展示 probeIncomplete 提示与祖先继承态回显
    expect(screen.getByText(/目录较大，暂未完成抽样/)).toBeDefined()
    expect(screen.getByText('[项目]内容描述')).toBeDefined()
  })

  it('evolved 态展示确定性综述与可点击受控标签胶囊，点击触发 onSelectTag 携 codePath', async () => {
    const onSelectTag = vi.fn()
    mockGetDirectoryProfileView.mockImplementation(async (dirPath: string, requestId: string) => ({
      requestId,
      profileEpoch: 2,
      directoryPath: dirPath,
      view: {
        directoryPath: dirPath,
        phase: 'evolved',
        dataSource: 'db',
        isSampled: false,
        totalFileCount: 10,
        analyzedFileCount: 8,
        fileTypeDistribution: { document: 8, image: 2 },
        topTags: [
          {
            tagCode: 'omw.contract',
            viaParentCode: 'builtin.content_tags',
            codePath: '/builtin.content_tags/omw.contract',
            displayName: '合同',
            fileCount: 6,
            coverageRatio: 0.75
          },
          {
            tagCode: 'omw.invoice',
            viaParentCode: 'builtin.content_tags',
            codePath: '/builtin.content_tags/omw.invoice',
            displayName: '发票',
            fileCount: 4,
            coverageRatio: 0.5
          }
        ],
        updatedAt: '2026-12-05T00:00:00Z'
      }
    }))

    render(
      <MemoryRouter>
        <DirectoryProfileSection dirPath="D:\\docs" onSelectTag={onSelectTag} />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByTestId('profile-top-tag-omw.contract')).toBeDefined()
    })

    fireEvent.click(screen.getByTestId('profile-top-tag-omw.contract'))
    expect(onSelectTag).toHaveBeenCalledTimes(1)
    expect(onSelectTag.mock.calls[0][0].codePath).toBe('/builtin.content_tags/omw.contract')
  })

  it('isUnit 最小单元仅展示只读概览，不渲染普通目录规则编辑器', async () => {
    mockGetDirectoryProfileView.mockImplementation(async (dirPath: string, requestId: string) => ({
      requestId,
      profileEpoch: 1,
      directoryPath: dirPath,
      view: {
        directoryPath: dirPath,
        phase: 'unit_readonly',
        dataSource: 'db',
        isSampled: false,
        totalFileCount: 5,
        analyzedFileCount: 5,
        fileTypeDistribution: { code: 5 },
        topTags: [],
        updatedAt: '2026-12-05T00:00:00Z'
      }
    }))

    render(
      <MemoryRouter>
        <DirectoryProfileSection dirPath="D:\\repo" isUnit={true} />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByTestId('directory-profile-unit_readonly')).toBeDefined()
    })
    expect(screen.queryByTestId('directory-policy-editor')).toBeNull()
  })

  it('DirectoryPolicyImportModal：支持围栏粘贴唤起、实时样本预览、日期重复告警与字段级 patch 保存', async () => {
    mockGetDirectoryProfileView.mockResolvedValue({
      requestId: 'dp-1',
      profileEpoch: 1,
      directoryPath: 'D:\\docs',
      view: {
        directoryPath: 'D:\\docs',
        phase: 'cold_start',
        dataSource: 'probe',
        isSampled: true,
        totalFileCount: 3,
        analyzedFileCount: 0,
        fileTypeDistribution: { document: 3 },
        topTags: [],
        sampledStems: ['甲公司年度采购合同'],
        updatedAt: '2026-12-05T00:00:00Z'
      }
    })

    render(
      <MemoryRouter>
        <DirectoryProfileSection dirPath={'D:\\docs'} />
      </MemoryRouter>
    )

    // 打开编辑态并在输入框粘贴围栏规则 JSON 自动唤起弹窗
    fireEvent.click(screen.getByTitle('编辑智能文件名格式'))
    const input = screen.getByTestId('naming-pattern-input')
    const fencedJson =
      '```json\n{"namingPattern":"[年份]项目_内容描述","namingTemplate":"{MOD:YYYY-MM}_{SMART_NAME}","analysisStrategy":"关注签约方"}\n```'

    fireEvent.paste(input, {
      clipboardData: { getData: () => fencedJson }
    })

    await waitFor(() => {
      expect(screen.getByTestId('directory-policy-import-modal')).toBeDefined()
    })

    // 仅在右上角提供关闭 ×，底部右下角操作栏不显示「取消」按钮
    const footer = screen.getByTestId('policy-modal-footer')
    expect(footer.textContent).not.toContain('取消')

    // 传入围栏文本唤起时默认定位到第 4 步，直接展示粘贴输入框、解析状态与实时预览
    const step4 = screen.getByTestId('policy-external-step-4')
    const textarea = screen.getByTestId('policy-import-textarea')
    expect(step4.contains(textarea)).toBe(true)
    expect(step4.textContent).toContain('粘贴到下方输入框')
    expect(step4.textContent).toContain('已识别规则')
    expect(step4.contains(screen.getByTestId('policy-date-duplication-warning'))).toBe(true)
    expect(step4.contains(screen.getByTestId('policy-template-preview'))).toBe(true)

    // 通过 4 步 Stepper 切换到第 1 步（提示词预览 + 脱敏开关；复制按钮统一在右下角）
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-1'))
    const step1 = screen.getByTestId('policy-external-step-1')
    expect(step1.contains(screen.getByTestId('policy-prompt-preview'))).toBe(true)
    const anonymizeCheckbox = screen.getByTestId('policy-anonymize-checkbox') as HTMLInputElement
    expect(anonymizeCheckbox.checked).toBe(false)
    expect(step1.contains(anonymizeCheckbox)).toBe(true)
    const copyBtn = screen.getByTestId('policy-copy-prompt-btn')
    expect(footer.contains(copyBtn)).toBe(true)

    // 点击第 1 步右下角复制按钮自动进入第 2 步（外部 AI 选择）
    fireEvent.click(copyBtn)
    await waitFor(() => {
      expect(screen.getByTestId('policy-external-step-2')).toBeDefined()
    })
    const step2 = screen.getByTestId('policy-external-step-2')
    for (const providerName of [
      '千问',
      '秘塔 AI',
      '纳米 AI',
      '智谱 Z.ai',
      '豆包',
      'DeepSeek',
      'ChatGPT',
      'Duck.ai',
      'Copilot',
      'Perplexity',
      'Grok',
      'Claude',
      'Gemini',
      'Kimi',
      '元宝'
    ]) {
      expect(step2.contains(screen.getByText(providerName))).toBe(true)
    }
    expect(screen.queryByTestId('policy-more-providers-btn')).toBeNull()

    // 任选一个外部 AI 自动弹出网页并进入第 3 步（骨架屏演示动画 + 右下角「我已获得外部AI回复的结果」）
    fireEvent.click(screen.getByText('豆包'))
    const step3 = screen.getByTestId('policy-external-step-3')
    expect(step3.contains(screen.getByTestId('external-ai-paste-demo-skeleton'))).toBe(true)
    const gotReplyBtn = screen.getByTestId('policy-got-reply-btn')
    expect(footer.contains(gotReplyBtn)).toBe(true)
    expect(gotReplyBtn.textContent).toContain('我已获得外部AI回复的结果')

    // 点击「我已获得外部AI回复的结果」进入第 4 步
    fireEvent.click(gotReplyBtn)
    const step4Again = screen.getByTestId('policy-external-step-4')
    const textareaAgain = screen.getByTestId('policy-import-textarea')

    // 粘贴空 JSON {} 时不显示「已识别规则」徽章且保存按钮禁用；粘贴非法文本展示错误提示
    fireEvent.change(textareaAgain, { target: { value: '{}' } })
    expect(step4Again.textContent).not.toContain('已识别规则')
    expect((screen.getByTestId('policy-import-apply-btn') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(textareaAgain, { target: { value: 'not-a-valid-policy' } })
    expect(step4Again.contains(screen.getByTestId('policy-parse-error'))).toBe(true)
    expect((screen.getByTestId('policy-import-apply-btn') as HTMLButtonElement).disabled).toBe(true)
    // 恢复合法规则文本以继续后续切换与保存断言
    fireEvent.change(textareaAgain, { target: { value: fencedJson } })
    expect(step4Again.textContent).toContain('已识别规则')

    // 切到「当前引擎直出」时隐藏外部 4 步引导与原始 JSON 粘贴框，直接展示解析后的字段预览卡片
    fireEvent.click(screen.getByText('当前引擎直出'))
    expect(screen.queryByTestId('policy-external-step-1')).toBeNull()
    expect(screen.queryByTestId('policy-external-step-2')).toBeNull()
    expect(screen.queryByTestId('policy-external-step-3')).toBeNull()
    expect(screen.queryByTestId('policy-external-step-4')).toBeNull()
    expect(screen.queryByTestId('policy-import-textarea')).toBeNull()
    expect(screen.getByTestId('policy-template-preview')).toBeDefined()

    // 保存所选规则 -> 调用 updateDirectoryContextAnalysis
    fireEvent.click(screen.getByTestId('policy-import-apply-btn'))
    await waitFor(() => {
      expect(mockUpdateDirectoryContextAnalysis).toHaveBeenCalledWith('D:\\docs', {
        namingPattern: '[年份]项目_内容描述',
        namingTemplate: '{MOD:YYYY-MM}_{SMART_NAME}',
        analysisStrategy: '关注签约方'
      })
    })
  })

  it('分析重点使用多行 Textarea 编辑控件', async () => {
    mockGetDirectoryProfileView.mockImplementation(async (dirPath: string, requestId: string) => ({
      requestId,
      profileEpoch: 1,
      directoryPath: dirPath,
      view: {
        directoryPath: dirPath,
        phase: 'cold_start',
        dataSource: 'probe',
        isSampled: true,
        totalFileCount: 1,
        analyzedFileCount: 0,
        fileTypeDistribution: { document: 1 },
        topTags: [],
        updatedAt: '2026-12-05T00:00:00Z'
      }
    }))

    render(
      <MemoryRouter>
        <DirectoryProfileSection dirPath={'D:\\docs'} />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByTestId('directory-profile-cold_start')).toBeDefined()
    })
    expect(screen.getByTestId('open-policy-import-btn').textContent).toContain('AI帮你填写')
    const tip = screen.getByTestId('persistent-tooltip-badge-real-dir-ai-fill')
    expect(tip.getAttribute('data-mode')).toBe('badge')
    expect(tip.getAttribute('data-step')).toBe('1')
    expect(tip.getAttribute('data-content')).toBeNull()
    const strategyInput = screen.getByTestId('analysis-strategy-input')
    expect(strategyInput.tagName).toBe('TEXTAREA')
  })

  it('手动编辑附加属性模板：code 查表显示中文、输入中文转 code 保存、未知维度 toast 拦截不保存', async () => {
    mockGetDirectoryProfileView.mockImplementation(async (dirPath: string, requestId: string) => ({
      requestId,
      profileEpoch: 1,
      directoryPath: dirPath,
      view: {
        directoryPath: dirPath,
        phase: 'cold_start',
        dataSource: 'probe',
        isSampled: true,
        totalFileCount: 1,
        analyzedFileCount: 0,
        fileTypeDistribution: { document: 1 },
        topTags: [],
        updatedAt: '2026-12-05T00:00:00Z'
      }
    }))
    mockGetEffectiveDirectoryConfig.mockResolvedValue({
      namingTemplate: '[{TAG:builtin.file_purpose}]{SMART_NAME}_{MOD:YYYYMMDD}'
    })

    render(
      <MemoryRouter>
        <DirectoryProfileSection dirPath={'D:\\docs'} />
      </MemoryRouter>
    )

    const templateInput = (await screen.findByTestId('naming-template-input')) as HTMLInputElement
    await waitFor(() => {
      expect(templateInput.value).toBe('[{TAG:文件用途}]{SMART_NAME}_{MOD:YYYYMMDD}')
    })

    const saveButtons = screen.getAllByRole('button', { name: '保存' })
    const templateSaveBtn = saveButtons[0]

    // 1. 输入未知维度或具体标签值（非 dimension） -> 透传主进程查 tag_aliases DB 校验，主进程拒绝后 toast.error
    mockUpdateDirectoryContextAnalysis.mockRejectedValueOnce(
      new Error('TEMPLATE_UNKNOWN_TAG_DIMENSION')
    )
    fireEvent.change(templateInput, { target: { value: '[{TAG:不存在维度}]{SMART_NAME}' } })
    fireEvent.click(templateSaveBtn)

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })

    vi.mocked(toast.error).mockClear()
    mockUpdateDirectoryContextAnalysis.mockRejectedValueOnce(
      new Error('TEMPLATE_UNKNOWN_TAG_DIMENSION')
    )
    fireEvent.change(templateInput, { target: { value: '[{TAG:4K}]{SMART_NAME}' } })
    fireEvent.click(templateSaveBtn)

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })
    mockUpdateDirectoryContextAnalysis.mockClear()

    // 2. 输入受控中文维度 -> 查表转换为 code 后保存
    fireEvent.change(templateInput, {
      target: { value: '[{TAG:文件类型}]{SMART_NAME}_{CRE:YYYYMMDD}' }
    })
    fireEvent.click(templateSaveBtn)

    await waitFor(() => {
      expect(mockUpdateDirectoryContextAnalysis).toHaveBeenCalledWith('D:\\docs', {
        namingTemplate: '[{TAG:builtin.file_type}]{SMART_NAME}_{CRE:YYYYMMDD}'
      })
    })

    // 3. 输入合法 code 且带尾随 .pdf -> 保存剥离扩展名，输入框同步回显为规范中文
    fireEvent.change(templateInput, {
      target: { value: '[{TAG:builtin.file_type}]{SMART_NAME}.pdf' }
    })
    fireEvent.click(templateSaveBtn)

    await waitFor(() => {
      expect(mockUpdateDirectoryContextAnalysis).toHaveBeenCalledWith('D:\\docs', {
        namingTemplate: '[{TAG:builtin.file_type}]{SMART_NAME}'
      })
      expect(templateInput.value).toBe('[{TAG:文件类型}]{SMART_NAME}')
    })
  })

  it('AI 导入弹窗解析含 {TAG:文件用途} 的规则包时：预览卡片查表显示中文、保存落库为受控 code', async () => {
    mockGetDirectoryProfileView.mockImplementation(async (dirPath: string, requestId: string) => ({
      requestId,
      profileEpoch: 1,
      directoryPath: dirPath,
      view: {
        directoryPath: dirPath,
        phase: 'ready',
        dataSource: 'db',
        isSampled: false,
        totalFileCount: 5,
        analyzedFileCount: 5,
        fileTypeDistribution: { document: 5 },
        topTags: [],
        updatedAt: '2026-12-05T00:00:00Z'
      }
    }))

    render(
      <MemoryRouter>
        <DirectoryProfileSection dirPath={'D:\\docs'} />
      </MemoryRouter>
    )

    fireEvent.click(await screen.findByTestId('open-policy-import-btn'))
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-4'))
    const textarea = screen.getByTestId('policy-import-textarea')
    fireEvent.change(textarea, {
      target: {
        value: '```json\n{"namingTemplate":"[{TAG:文件用途}]{SMART_NAME}_{MOD:YYYYMMDD}"}\n```'
      }
    })

    // 预览卡片查表显示中文，不裸露 builtin.file_purpose
    expect(screen.getByText('[{TAG:文件用途}]{SMART_NAME}_{MOD:YYYYMMDD}')).toBeDefined()
    expect(screen.queryByText(/builtin\.file_purpose/)).toBeNull()

    // 点击应用 -> 落库为受控 code
    fireEvent.click(screen.getByTestId('policy-import-apply-btn'))
    await waitFor(() => {
      expect(mockUpdateDirectoryContextAnalysis).toHaveBeenCalledWith('D:\\docs', {
        namingTemplate: '[{TAG:builtin.file_purpose}]{SMART_NAME}_{MOD:YYYYMMDD}'
      })
    })
  })

  it('生成式引擎未开启但未明确关闭时，目录分析规则提示需开启生成式引擎并支持直达开启', async () => {
    useConfigStore.setState({ config: { AI_SERVICE_MODE: 'local' } as any })

    render(
      <MemoryRouter>
        <DirectoryPolicyEditorSection
          dirPath={'D:\\docs'}
          isGenerativeAiEnabled={false}
          isLightweightModel={true}
          onOpenImportModal={vi.fn()}
        />
      </MemoryRouter>
    )

    const banner = await screen.findByTestId('generative-ai-disabled-hint')
    expect(banner.textContent).toContain('有两项配置需要开启生成式引擎。')
    // 轻量模型提示与未开启提示互斥
    expect(screen.queryByTestId('lightweight-model-hint')).toBeNull()
    // 两个受限字段标题旁均有「需开启生成式引擎」胶囊提示
    expect(screen.getAllByText('需开启生成式引擎')).toHaveLength(2)

    fireEvent.click(screen.getByTestId('directory-policy-enable-ai-btn'))
    expect(mockOpenSettings).toHaveBeenCalledWith(SettingsCategory.AI_ENGINE_CONFIG)
  })

  it('全局设置明确关闭生成式引擎时，隐藏提示条以及「智能文件名格式」与「分析重点」配置项，仅保留「附加属性模板」', async () => {
    useConfigStore.setState({ config: { AI_SERVICE_MODE: 'disabled' } as any })
    const { unmount } = render(
      <MemoryRouter>
        <DirectoryPolicyEditorSection
          dirPath={'D:\\docs'}
          isGenerativeAiEnabled={false}
          onOpenImportModal={vi.fn()}
        />
      </MemoryRouter>
    )
    try {
      // 等待异步配置同步完成，避免 act 警告
      await waitFor(() => {
        expect(mockGetEffectiveDirectoryConfig).toHaveBeenCalledWith('D:\\docs')
      })
      // 附加属性模板仍正常渲染
      expect(screen.getByTestId('naming-template-input')).toBeDefined()
      // 不再显示提示条以及依赖生成式引擎的两个配置项
      expect(screen.queryByTestId('generative-ai-disabled-hint')).toBeNull()
      expect(screen.queryByText('智能文件名格式')).toBeNull()
      expect(screen.queryByText('分析重点')).toBeNull()
      expect(screen.queryByTestId('analysis-strategy-input')).toBeNull()
      expect(screen.queryByText('需开启生成式引擎')).toBeNull()
    } finally {
      unmount()
      // 复位 store 状态避免影响其他用例
      useConfigStore.setState({ config: { AI_SERVICE_MODE: 'local' } as any })
    }
  })

  it('DirectoryPolicyImportModal：第 4 步误粘贴第 1 步提示词时应拦截写入、切回第 2 步高亮聚焦并弹出 toast 引导', async () => {
    render(
      <DirectoryPolicyImportModal
        open={true}
        dirPath={'D:\\docs'}
        onClose={vi.fn()}
        onApply={vi.fn().mockResolvedValue(undefined)}
      />
    )

    const promptEl = screen.getByTestId('policy-prompt-preview')
    await waitFor(() => {
      expect(promptEl.textContent).toBeTruthy()
      expect(promptEl.textContent).not.toContain('正在准备目录概览说明')
    })

    const generatedPrompt = promptEl.textContent || ''

    // 直接切换到第 4 步测试误粘贴拦截
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-4'))
    const textarea = screen.getByTestId('policy-import-textarea') as HTMLTextAreaElement

    vi.useFakeTimers()
    try {
      // 模拟用户将第 1 步提示词（带 CRLF 换行与尾部空白）直接粘贴到第 4 步输入框
      fireEvent.paste(textarea, {
        clipboardData: {
          getData: () => `${generatedPrompt.replace(/\n/g, '\r\n')}   `
        }
      })

      act(() => {
        vi.advanceTimersByTime(32)
      })

      // 自动切回第 2 步并高亮聚焦
      const step2 = screen.getByTestId('policy-external-step-2')
      expect(screen.queryByTestId('policy-parse-error')).toBeNull()
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringContaining('第 2 步'),
        5000,
        'external-ai-step2-paste-guard'
      )
      expect(step2.classList.contains('ring-2')).toBe(true)
      expect(step2.classList.contains('ring-primary/70')).toBe(true)

      // 1.8s 后开始淡出，再过 500ms 清理过渡类
      act(() => {
        vi.advanceTimersByTime(1800)
      })
      expect(step2.classList.contains('ring-2')).toBe(false)
      act(() => {
        vi.advanceTimersByTime(500)
      })
      expect(step2.classList.contains('transition-all')).toBe(false)

      // 切回第 4 步验证 onChange 兜底同样拦截第 1 步提示词并切回第 2 步
      fireEvent.click(screen.getByTestId('external-ai-stepper-step-4'))
      const textarea2 = screen.getByTestId('policy-import-textarea') as HTMLTextAreaElement
      fireEvent.change(textarea2, { target: { value: generatedPrompt } })
      expect(screen.getByTestId('policy-external-step-2')).toBeDefined()
      expect(toast.warning).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }

    // 切回第 4 步，正常外部 AI 回复仍可正常粘贴并解析
    fireEvent.click(screen.getByTestId('external-ai-stepper-step-4'))
    const textareaFinal = screen.getByTestId('policy-import-textarea') as HTMLTextAreaElement
    fireEvent.change(textareaFinal, {
      target: { value: '{"namingPattern":"[年份]项目_内容描述"}' }
    })
    expect(textareaFinal.value).toContain('namingPattern')
    expect(screen.getByTestId('policy-external-step-4').textContent).toContain('已识别规则')
  })
})
