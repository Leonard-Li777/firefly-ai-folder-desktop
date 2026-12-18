/**
 * 配置审计 Tab (`WorkspaceConfigAuditTab`) 与 Footer 动态状态轮播栏 (`FooterConfigTicker`) 单元测试
 *
 * 覆盖核心契约：
 * 1. 全量 4 模块分组审计（检索式引擎 / 文件内容萃取 / 目录插件配置 / 文件准入与包含排除），
 *    reuseBasicAnalysisData 去重仅归属「文件内容萃取」，9 个即将上线预告插件不进入审计表；
 * 2. 表头使用「全局设置」（绝不出现旧称「全局默认值」），绑定/未绑定工作流列显隐正确；
 * 3. 目录插件「全局设置」列真实展示全局运行态（已启用 / 已安装未启用 / 未安装 / 组件异常）；
 * 4. 筛选胶囊（全部 / 仅已自定义 / 仅受限降级）与空态、pending 态、loading 骨架态；
 * 5. 操作列：去配置跳转定位、去修复引导、自定义项行内恢复默认与失败报错；
 * 6. FooterConfigTicker：4 秒轮播（分析 / 视频三档 / OCR / 复用数据 / 自定义 / 受限降级）、
 *    悬停暂停、Tooltip 快照、降级琥珀提示点、点击直达配置审计对应筛选视角。
 */
import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'
import { DEFAULT_UNBOUND_AI_CONFIG } from '@firefly/types'

import { WorkspaceConfigAuditTab } from '../WorkspaceConfigAuditTab'
import { FooterConfigTicker } from '../../../common/FooterConfigTicker'
import {
  computeLocalEffectiveConfig,
  type WorkspaceRuntimeContextSnapshot
} from '../../../../lib/workspace-policy/workspace-ai-client'

function makeReadyWorkspace(overrides: Record<string, unknown> = {}): any {
  return {
    id: 101,
    name: '设计素材库',
    path: 'D:\\DesignAssets',
    whitelist_patterns: JSON.stringify(['.png', '.jpg', '.mp4']),
    workspace_config: JSON.stringify({
      schemaVersion: 1,
      status: 'ready',
      policyVersion: 2,
      workflowId: 'wf_video',
      workflowName: '视频剪辑工作流',
      baseAIConfig: {
        ...DEFAULT_UNBOUND_AI_CONFIG,
        analysisMode: 'quick_name',
        videoQuotaMax: 32,
        ocrModelSize: 'tiny'
      },
      overrides: {
        videoQuotaMax: 120,
        ocrModelSize: 'small'
      },
      workflowPluginDefaults: ['asr_sensevoice_onnx'],
      pluginOverrides: {
        perception_nsfw: true
      },
      customExcludeRules: [
        {
          id: 'ex-1',
          type: 'directory',
          value: 'cache',
          isSystem: false,
          isActive: true
        }
      ],
      ...overrides
    })
  }
}

function makeRuntimeSnapshot(
  overrides: Partial<WorkspaceRuntimeContextSnapshot> = {}
): WorkspaceRuntimeContextSnapshot {
  return {
    contextEpoch: 1,
    workspaceId: 1,
    generativeAiEnabled: true,
    globalEmbeddingProfile: 'gemma_unified',
    libreOfficeInstalled: true,
    isProTier: false,
    videoInferenceBackend: 'gpu',
    moduleStates: {
      asr_sensevoice_onnx: { availability: 'approved', installed: true, active: true },
      perception_nsfw: { availability: 'approved', installed: true, active: false }
    },
    ...overrides
  }
}

describe('WorkspaceConfigAuditTab 配置审计', () => {
  const mockApplyMutation = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockApplyMutation.mockResolvedValue({ success: true, policyVersion: 3 })
    ;(window as any).electronAPI = {
      applyWorkspacePolicyMutation: mockApplyMutation
    }
  })

  it('全量展示 4 大模块分组，表头使用「全局设置」而非「全局默认值」，且去重 reuseBasicAnalysisData', () => {
    const ws = makeReadyWorkspace()
    const snapshot = makeRuntimeSnapshot()
    const resolved = computeLocalEffectiveConfig({
      parsedConfig: JSON.parse(ws.workspace_config),
      runtimeSnapshot: snapshot
    })

    render(
      <WorkspaceConfigAuditTab
        workspace={ws}
        resolvedEffectiveConfig={resolved}
        runtimeSnapshot={snapshot}
        hasBoundWorkflow={true}
        filterMode="all"
        onFilterModeChange={vi.fn()}
        onNavigateToField={vi.fn()}
        onFixAction={vi.fn()}
        onRerunWizard={vi.fn()}
        onApplyDefaultReady={vi.fn()}
        onMutationSuccess={vi.fn()}
      />
    )

    // 4 个分组全部存在
    expect(screen.getByTestId('audit-group-basic_ai_engine')).toBeInTheDocument()
    expect(screen.getByTestId('audit-group-content_extraction')).toBeInTheDocument()
    expect(screen.getByTestId('audit-group-workspace_plugins')).toBeInTheDocument()
    expect(screen.getByTestId('audit-group-ignore_rules')).toBeInTheDocument()

    // 表头使用「全局设置」，绝不出现旧称「全局默认值」
    expect(screen.getAllByText('全局设置').length).toBeGreaterThan(0)
    expect(screen.queryByText('全局默认值')).toBeNull()
    expect(screen.getAllByText('工作流默认值').length).toBeGreaterThan(0)

    // reuseBasicAnalysisData 去重：全表仅出现一次且位于文件内容萃取分组
    expect(screen.getAllByTestId('audit-row-reuseBasicAnalysisData')).toHaveLength(1)
    expect(
      within(screen.getByTestId('audit-group-content_extraction')).getByTestId(
        'audit-row-reuseBasicAnalysisData'
      )
    ).toBeInTheDocument()

    // 目录插件仅展示已上线 2 项，排除 coming_soon 预告插件，且全局设置列反映真实插件状态
    const pluginsGroup = screen.getByTestId('audit-group-workspace_plugins')
    expect(within(pluginsGroup).getByText('语音听写')).toBeInTheDocument()
    expect(within(pluginsGroup).getByText('已启用')).toBeInTheDocument()
    expect(within(pluginsGroup).getByText('内容安全识别')).toBeInTheDocument()
    expect(within(pluginsGroup).getByText('已安装未启用')).toBeInTheDocument()
    expect(screen.queryByText('照片人物识别')).toBeNull()

    // 准入规则摘要行正确渲染
    const ignoreGroup = screen.getByTestId('audit-group-ignore_rules')
    expect(within(ignoreGroup).getByText('文件包含规则')).toBeInTheDocument()
    expect(within(ignoreGroup).getAllByText('仅 3 类格式').length).toBeGreaterThan(0)
    expect(within(ignoreGroup).getByText('专属排除规则')).toBeInTheDocument()
    expect(within(ignoreGroup).getByText('额外排除 1 条')).toBeInTheDocument()
  })

  it('操作列支持「去配置」跳转、「去修复」降级引导与自定义项行内「恢复默认」', async () => {
    const ws = makeReadyWorkspace()
    const snapshot = makeRuntimeSnapshot()
    const resolved = computeLocalEffectiveConfig({
      parsedConfig: JSON.parse(ws.workspace_config),
      runtimeSnapshot: snapshot
    })
    const onNavigateToField = vi.fn()
    const onFixAction = vi.fn()
    const onMutationSuccess = vi.fn()

    render(
      <WorkspaceConfigAuditTab
        workspace={ws}
        resolvedEffectiveConfig={resolved}
        runtimeSnapshot={snapshot}
        hasBoundWorkflow={true}
        filterMode="all"
        onFilterModeChange={vi.fn()}
        onNavigateToField={onNavigateToField}
        onFixAction={onFixAction}
        onRerunWizard={vi.fn()}
        onApplyDefaultReady={vi.fn()}
        onMutationSuccess={onMutationSuccess}
      />
    )

    // 点击「去配置」跳转至对应 Tab 与字段
    fireEvent.click(screen.getByTestId('audit-goto-ocrModelSize'))
    expect(onNavigateToField).toHaveBeenCalledWith('content_extraction', 'ocrModelSize')

    // 点击插件降级行「去修复」
    fireEvent.click(screen.getByTestId('audit-fix-perception_nsfw'))
    expect(onFixAction).toHaveBeenCalledWith('enable_global_plugin', 'perception_nsfw')

    // 点击自定义项行内「恢复默认」
    fireEvent.click(screen.getByTestId('audit-restore-videoQuotaMax'))
    await waitFor(() => {
      expect(mockApplyMutation).toHaveBeenCalledWith(101, {
        restoreOverrideFields: ['videoQuotaMax']
      })
    })
    expect(onMutationSuccess).toHaveBeenCalledTimes(1)
  })

  it('支持 pending 空态、loading 骨架态与筛选空态', () => {
    const pendingWs: any = {
      id: 102,
      name: '未初始化目录',
      path: 'D:\\Pending',
      workspace_config: JSON.stringify({ schemaVersion: 1, status: 'pending' })
    }
    const onRerunWizard = vi.fn()
    const onApplyDefaultReady = vi.fn()

    const { rerender } = render(
      <WorkspaceConfigAuditTab
        workspace={pendingWs}
        resolvedEffectiveConfig={null}
        runtimeSnapshot={null}
        hasBoundWorkflow={false}
        filterMode="all"
        onFilterModeChange={vi.fn()}
        onNavigateToField={vi.fn()}
        onFixAction={vi.fn()}
        onRerunWizard={onRerunWizard}
        onApplyDefaultReady={onApplyDefaultReady}
        onMutationSuccess={vi.fn()}
      />
    )

    expect(screen.getByText('当前工作目录尚未完成初始配置')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /运行配置向导/ }))
    expect(onRerunWizard).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /应用默认配置/ }))
    expect(onApplyDefaultReady).toHaveBeenCalledTimes(1)

    // Ready 但 resolvedEffectiveConfig 尚未就绪 → 骨架屏
    const readyWs = makeReadyWorkspace({
      overrides: {},
      pluginOverrides: {},
      customExcludeRules: []
    })
    readyWs.whitelist_patterns = '[]'
    rerender(
      <WorkspaceConfigAuditTab
        workspace={readyWs}
        resolvedEffectiveConfig={null}
        runtimeSnapshot={null}
        hasBoundWorkflow={false}
        filterMode="all"
        onFilterModeChange={vi.fn()}
        onNavigateToField={vi.fn()}
        onFixAction={vi.fn()}
        onRerunWizard={onRerunWizard}
        onApplyDefaultReady={onApplyDefaultReady}
        onMutationSuccess={vi.fn()}
      />
    )
    expect(screen.getByTestId('config-audit-loading')).toBeInTheDocument()

    // 筛选「仅已自定义」为 0 → 正向空态
    const snapshot = makeRuntimeSnapshot({
      isProTier: true,
      moduleStates: {
        asr_sensevoice_onnx: { availability: 'approved', installed: true, active: true },
        perception_nsfw: { availability: 'approved', installed: true, active: true }
      }
    })
    const cleanResolved = computeLocalEffectiveConfig({
      parsedConfig: JSON.parse(readyWs.workspace_config),
      runtimeSnapshot: snapshot
    })
    const onFilterModeChange = vi.fn()
    rerender(
      <WorkspaceConfigAuditTab
        workspace={readyWs}
        resolvedEffectiveConfig={cleanResolved}
        runtimeSnapshot={snapshot}
        hasBoundWorkflow={false}
        filterMode="custom"
        onFilterModeChange={onFilterModeChange}
        onNavigateToField={vi.fn()}
        onFixAction={vi.fn()}
        onRerunWizard={onRerunWizard}
        onApplyDefaultReady={onApplyDefaultReady}
        onMutationSuccess={vi.fn()}
      />
    )
    expect(screen.getByTestId('config-audit-empty-filter')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看全部配置' }))
    expect(onFilterModeChange).toHaveBeenCalledWith('all')
  })

  it('绑定工作流且未修改文件包含规则时，归类为工作流默认而非用户自定义', async () => {
    const presetExts = ['.mp4', '.mov', '.mkv']
    ;(window as any).electronAPI.getLocalWorkflows = vi.fn().mockResolvedValue({
      workflows: [
        {
          id: 'wf_video',
          workspace_config: JSON.stringify({
            customIncludeRules: presetExts.map(ext => ({
              type: 'extension',
              value: ext,
              isSystem: true,
              isActive: true
            }))
          })
        }
      ]
    })

    const ws = makeReadyWorkspace({
      customIncludeRules: presetExts.map(ext => ({
        type: 'extension',
        value: ext,
        isSystem: true,
        isActive: true
      }))
    })
    ws.whitelist_patterns = JSON.stringify(presetExts)
    const snapshot = makeRuntimeSnapshot()
    const resolved = computeLocalEffectiveConfig({
      parsedConfig: JSON.parse(ws.workspace_config),
      runtimeSnapshot: snapshot
    })

    render(
      <WorkspaceConfigAuditTab
        workspace={ws}
        resolvedEffectiveConfig={resolved}
        runtimeSnapshot={snapshot}
        hasBoundWorkflow={true}
        filterMode="all"
        onFilterModeChange={vi.fn()}
        onNavigateToField={vi.fn()}
        onFixAction={vi.fn()}
        onRerunWizard={vi.fn()}
        onApplyDefaultReady={vi.fn()}
        onMutationSuccess={vi.fn()}
      />
    )

    const includeRow = screen.getByTestId('audit-row-admission_include_rules')
    await waitFor(() => {
      // 用户自定义列应显示 —（非紫色自定义值），工作流默认值与最终结算值均显示「仅 3 类格式」
      expect(within(includeRow).getByText('—')).toBeInTheDocument()
      expect(within(includeRow).getAllByText('仅 3 类格式')).toHaveLength(2)
    })
  })

  it('生成式引擎未开启时，最小单元识别提示词与目录分析规则（智能文件名格式、分析重点）均纳入受限降级', async () => {
    ;(window as any).electronAPI.getEffectiveDirectoryConfig = vi.fn().mockResolvedValue({
      namingPattern: '[项目名]_[日期]_[主题]',
      analysisStrategy: '重点识别合同金额与签署方'
    })

    const ws = makeReadyWorkspace({
      enableUnitRecognition: false,
      unitRecognitionPrompt: ''
    })
    const snapshot = makeRuntimeSnapshot({
      generativeAiEnabled: false
    })
    const resolved = computeLocalEffectiveConfig({
      parsedConfig: JSON.parse(ws.workspace_config),
      runtimeSnapshot: snapshot
    })
    const onFixAction = vi.fn()

    render(
      <WorkspaceConfigAuditTab
        workspace={ws}
        resolvedEffectiveConfig={resolved}
        runtimeSnapshot={snapshot}
        hasBoundWorkflow={false}
        filterMode="degraded"
        onFilterModeChange={vi.fn()}
        onNavigateToField={vi.fn()}
        onFixAction={onFixAction}
        onRerunWizard={vi.fn()}
        onApplyDefaultReady={vi.fn()}
        onMutationSuccess={vi.fn()}
      />
    )

    // 等待目录分析规则异步加载完成（避免 act 警告）
    const namingRow = await screen.findByTestId('audit-row-directory_naming_pattern')
    const strategyRow = screen.getByTestId('audit-row-directory_analysis_strategy')

    // 1. 最小单元识别提示词即使为空且未开启开关，也应被纳入受限降级
    const unitPromptRow = screen.getByTestId('audit-row-unitRecognitionPrompt')
    expect(within(unitPromptRow).getByText('最小单元识别提示词')).toBeInTheDocument()
    expect(within(unitPromptRow).getByText(/生成式引擎未开/)).toBeInTheDocument()
    fireEvent.click(within(unitPromptRow).getByRole('button', { name: '去修复' }))
    expect(onFixAction).toHaveBeenCalledWith('open_generative_engine', undefined)

    // 2. 目录分析规则：智能文件名格式 & 分析重点 纳入受限降级，且无「去配置」按钮
    expect(within(namingRow).getByText('智能文件名格式')).toBeInTheDocument()
    expect(within(namingRow).getByText(/生成式引擎未开/)).toBeInTheDocument()
    expect(within(namingRow).queryByRole('button', { name: '去配置' })).not.toBeInTheDocument()

    expect(within(strategyRow).getByText('分析重点')).toBeInTheDocument()
    expect(within(strategyRow).getByText(/生成式引擎未开/)).toBeInTheDocument()
    expect(within(strategyRow).queryByRole('button', { name: '去配置' })).not.toBeInTheDocument()

    onFixAction.mockClear()
    fireEvent.click(within(namingRow).getByRole('button', { name: '去修复' }))
    expect(onFixAction).toHaveBeenCalledWith('open_generative_engine', undefined)
  })
})

describe('FooterConfigTicker Footer 动态配置状态栏', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('按 4 秒轮播分析模式 / 视频档位 / OCR / 复用数据 / 自定义 / 受限降级，悬停暂停，点击直达配置审计', () => {
    const ws = makeReadyWorkspace()
    const snapshot = makeRuntimeSnapshot()
    const onOpenConfigAudit = vi.fn()

    render(
      <FooterConfigTicker
        currentWorkspace={ws}
        runtimeSnapshot={snapshot}
        onOpenConfigAudit={onOpenConfigAudit}
      />
    )

    const ticker = screen.getByTestId('footer-config-ticker')
    // 初始展示分析模式
    expect(ticker.textContent).toContain('分析')
    expect(ticker.textContent).toContain('增强分析')
    // 存在降级项时展示琥珀色提示点
    expect(screen.getByTestId('footer-config-degraded-dot')).toBeInTheDocument()
    // Tooltip 包含全部关键参数与 OCR（共识命名）
    expect(ticker.getAttribute('title')).toContain('OCR：')
    expect(ticker.getAttribute('title')).toContain('复用数据：')

    // 4 秒后切到视频档位
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(ticker.textContent).toContain('视频')

    // 4 秒后切到 OCR
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(ticker.textContent).toContain('OCR')

    // 鼠标悬停暂停轮播
    fireEvent.mouseEnter(ticker)
    act(() => {
      vi.advanceTimersByTime(8000)
    })
    expect(ticker.textContent).toContain('OCR')

    // 离开后继续轮播到复用数据
    fireEvent.mouseLeave(ticker)
    act(() => {
      vi.advanceTimersByTime(4000)
    })
    expect(ticker.textContent).toContain('复用数据')

    // 点击直达配置审计
    fireEvent.click(ticker)
    expect(onOpenConfigAudit).toHaveBeenCalledWith('config_audit')
  })

  it('无活动工作目录时展示静态「配置审计」按钮', () => {
    const onOpenConfigAudit = vi.fn()
    render(
      <FooterConfigTicker
        currentWorkspace={null}
        runtimeSnapshot={null}
        onOpenConfigAudit={onOpenConfigAudit}
      />
    )
    const ticker = screen.getByTestId('footer-config-ticker')
    expect(ticker.textContent).toContain('配置审计')
    fireEvent.click(ticker)
    expect(onOpenConfigAudit).toHaveBeenCalledWith('config_audit')
  })
})
