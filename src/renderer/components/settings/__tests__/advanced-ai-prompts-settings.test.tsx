/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { DEFAULT_UNBOUND_AI_CONFIG, type WorkspaceDirectory } from '@firefly/types'

const mockOpenSettings = vi.fn()
const mockConfigMap: Record<string, unknown> = {}
const mockToastError = vi.fn()
const mockSubmitMutation = vi.fn()

vi.mock('../../../stores/settings-store', () => ({
  useSettingsConfig: () => ({}),
  useSettingsStore: (selector: (s: any) => any) =>
    selector({
      getConfigValue: (key: string) => mockConfigMap[key],
      openSettings: mockOpenSettings
    })
}))

vi.mock('../../common/Toast', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: vi.fn(),
    info: vi.fn()
  }
}))

vi.mock('../../../lib/posthog', () => ({
  captureEvent: vi.fn()
}))

vi.mock('../../../lib/workspace-policy/workspace-ai-client', () => ({
  submitWorkspacePolicyMutation: (...args: unknown[]) => mockSubmitMutation(...args),
  getMutationErrorText: (_res: unknown, fallback: string) => fallback
}))

import { AdvancedAIPromptsSettings } from '../advanced-ai-prompts-settings'

const makeWorkspace = (): WorkspaceDirectory => ({
  id: 101,
  name: 'Docs',
  path: 'D:/Docs',
  type: 'LOCAL',
  workspace_config: JSON.stringify({
    status: 'ready',
    workflowId: 'wf_doc_archive',
    presetVersion: 4,
    policyVersion: 1,
    baseAIConfig: {
      ...DEFAULT_UNBOUND_AI_CONFIG
    },
    overrides: {},
    configuredAt: Date.now()
  })
})

describe('AdvancedAIPromptsSettings 运行态生成式引擎事实源对齐 (#270)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockConfigMap.AI_SERVICE_MODE = 'local'
  })

  afterEach(() => {
    cleanup()
  })

  it('静态 AI_SERVICE_MODE=local 但运行态 isGenerativeAiEnabled=false 时，必须展示未开启锁定而非误判已生效', () => {
    render(
      <AdvancedAIPromptsSettings
        workspace={makeWorkspace()}
        hasBoundWorkflow={true}
        isGenerativeAiEnabled={false}
        isActive={true}
      />
    )

    expect(screen.getByText('需开启生成式引擎')).toBeTruthy()
    expect(screen.getAllByText('生成式引擎未开启，提示词暂不生效').length).toBe(2)
    expect(screen.queryByText('已生效')).toBeNull()
  })

  it('运行态 isGenerativeAiEnabled=true 时，即使静态配置为 disabled 也应判定已生效', () => {
    mockConfigMap.AI_SERVICE_MODE = 'disabled'

    render(
      <AdvancedAIPromptsSettings
        workspace={makeWorkspace()}
        hasBoundWorkflow={true}
        isGenerativeAiEnabled={true}
        isActive={true}
      />
    )

    expect(screen.getByText('已生效')).toBeTruthy()
    expect(screen.queryByText('需开启生成式引擎')).toBeNull()
  })

  it('未传 isGenerativeAiEnabled 但三态仲裁降级为 generative_ai_disabled 时，同样展示未开启锁定', () => {
    render(
      <AdvancedAIPromptsSettings
        workspace={makeWorkspace()}
        hasBoundWorkflow={true}
        resolvedFields={{
          qualityScorePrompt: {
            fieldKey: 'qualityScorePrompt',
            expectedValue: '',
            effectiveValue: '',
            origin: 'workflow_default',
            degraded: true,
            degradationReason: 'generative_ai_disabled'
          }
        }}
        isActive={true}
      />
    )

    expect(screen.getByText('需开启生成式引擎')).toBeTruthy()
    expect(screen.queryByText('已生效')).toBeNull()
  })
})
