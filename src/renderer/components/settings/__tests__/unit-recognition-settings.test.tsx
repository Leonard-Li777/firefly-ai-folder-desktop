/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_UNBOUND_AI_CONFIG, type WorkspaceDirectory } from '@firefly/types'

const mockUpdateConfigValue = vi.fn()
const mockOpenSettings = vi.fn()
const mockConfigMap: Record<string, unknown> = {}
const mockToastError = vi.fn()
const mockSubmitMutation = vi.fn()

vi.mock('../../../stores/settings-store', () => ({
  useSettingsConfig: () => ({}),
  useSettingsStore: (selector: (s: any) => any) =>
    selector({
      getConfigValue: (key: string) => mockConfigMap[key],
      updateConfigValue: mockUpdateConfigValue,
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

import { UnitRecognitionSettings } from '../unit-recognition-settings'

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('UnitRecognitionSettings 盲审回归测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockConfigMap.AI_SERVICE_MODE = 'local'
    mockConfigMap.ENABLE_UNIT_RECOGNITION = false
    mockConfigMap.UNIT_RECOGNITION_PROMPT = ''
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('全局模式：开关保存失败应回滚 UI 状态，且旧请求失败不得覆盖最新操作态', async () => {
    const req1 = createDeferred<void>()
    const req2 = createDeferred<void>()
    mockUpdateConfigValue.mockReturnValueOnce(req1.promise).mockReturnValueOnce(req2.promise)

    render(<UnitRecognitionSettings />)
    const sw = screen.getByRole('switch') as HTMLButtonElement
    expect(sw.getAttribute('aria-checked')).toBe('false')

    // 连续切换：false -> true（req1），再切回 false（req2）
    fireEvent.click(sw)
    expect(sw.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(sw)
    expect(sw.getAttribute('aria-checked')).toBe('false')

    // req2 先成功，随后旧的 req1 失败：不得误回滚也不得误弹错误提示
    await act(async () => {
      req2.resolve()
      await req2.promise
    })
    await act(async () => {
      req1.reject(new Error('stale fail'))
      await Promise.resolve()
    })

    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(mockToastError).not.toHaveBeenCalled()

    // 单次请求失败：必须回滚至上次同步态并提示错误
    mockUpdateConfigValue.mockRejectedValueOnce(new Error('disk error'))
    fireEvent.click(sw)
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledTimes(1)
    })
    expect(sw.getAttribute('aria-checked')).toBe('false')
  })

  it('全局模式：isActive 由 true 切为 false 时应立即冲刷未落盘的防抖草稿', async () => {
    mockConfigMap.ENABLE_UNIT_RECOGNITION = true
    mockUpdateConfigValue.mockResolvedValue(undefined)

    const { rerender } = render(<UnitRecognitionSettings isActive={true} />)
    const textarea = screen.getByLabelText('最小单元识别提示词') as HTMLTextAreaElement

    fireEvent.change(textarea, { target: { value: '切页前未满500ms草稿' } })
    expect(mockUpdateConfigValue).not.toHaveBeenCalled()

    // 模拟 SystemSettingsDialog 切走 Tab 透传 isActive={false}
    rerender(<UnitRecognitionSettings isActive={false} />)

    await waitFor(() => {
      expect(mockUpdateConfigValue).toHaveBeenCalledWith(
        'UNIT_RECOGNITION_PROMPT',
        '切页前未满500ms草稿'
      )
    })
  })

  it('工作目录模式：优先使用运行态 isGenerativeAiEnabled=false 展示降级锁定，且纯空白变动不触发写盘', async () => {
    mockConfigMap.AI_SERVICE_MODE = 'local'
    mockSubmitMutation.mockResolvedValue({ success: true })

    const ws: WorkspaceDirectory = {
      id: 42,
      name: 'Photos',
      path: 'D:/Photos',
      type: 'LOCAL',
      workspace_config: JSON.stringify({
        status: 'ready',
        workflowId: 'wf_photo_gallery',
        presetVersion: 4,
        policyVersion: 1,
        baseAIConfig: {
          ...DEFAULT_UNBOUND_AI_CONFIG,
          enableUnitRecognition: true,
          unitRecognitionPrompt: ''
        },
        overrides: {
          unitRecognitionPrompt: '已有目录提示词'
        },
        configuredAt: Date.now()
      })
    }

    render(
      <UnitRecognitionSettings
        workspace={ws}
        hasBoundWorkflow={true}
        isGenerativeAiEnabled={false}
        isActive={true}
      />
    )

    // 虽然静态配置 AI_SERVICE_MODE='local'，但运行态快照 isGenerativeAiEnabled=false 时必须展示锁定提示
    expect(screen.getByText('需开启生成式引擎')).toBeTruthy()
    expect(screen.getByText('生成式引擎未开启，提示词暂不生效')).toBeTruthy()

    // 末尾添加空格后失焦：trimmed 与已同步值一致，不应触发无意义 IPC 写入
    const textarea = screen.getByLabelText('最小单元识别提示词') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '已有目录提示词   ' } })
    fireEvent.blur(textarea)

    await act(async () => {
      await Promise.resolve()
    })
    expect(mockSubmitMutation).not.toHaveBeenCalled()
  })
})
