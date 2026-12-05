// @vitest-environment jsdom
import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, renderHook, act } from '@testing-library/react'
import '@testing-library/jest-dom'

const FORBIDDEN_JARGON_RE =
  /\b(ASR|OCR|CLIP|ONNX|gemma_unified|classic_light|LibreOffice|300s|Token)\b/

const mockI18nChange = vi.fn(async (..._args: any[]) => {})
const mockLoggerWarn = vi.fn()

vi.mock('@app/languages', () => ({
  t: (s: string) => s,
  i18nScope: {
    change: (...args: any[]) => mockI18nChange(...args)
  },
  default: {
    change: (...args: any[]) => mockI18nChange(...args)
  }
}))

vi.mock('@voerkai18n/react', () => ({
  useVoerkaI18n: () => ({ t: (s: string) => s })
}))

vi.mock('@firefly/shared', async () => {
  const actual = await vi.importActual<any>('@firefly/shared')
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: (...args: any[]) => mockLoggerWarn(...args),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn()
    }
  }
})

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn()
}))

import { registerRendererConfigSync } from '../../../../stores/config-sync'
import { usePluginCenterStore } from '../../../../stores/plugin-center-store'
import { BasicAIEngineTab, detectNonAudioVideoWorkflow } from '../BasicAIEngineTab'
import { useOrganizeExecution } from '../../../file-explorer/Organize/hooks/organize-state/use-organize-execution'

describe('Ticket 05 Renderer Fixes (#78, #120, #125)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete (window as any).__fireflyConfigSyncRegistered
    document.documentElement.lang = ''
  })

  it('#78: config-sync 动态切语同步调用 i18nScope.change 并更新 document.documentElement.lang', async () => {
    let registeredCb: ((cfg: any) => Promise<void> | void) | null = null
    ;(window as any).electronAPI = {
      onConfigChange: vi.fn((cb: any) => {
        registeredCb = cb
        return () => {}
      })
    }

    registerRendererConfigSync()
    expect((window as any).electronAPI.onConfigChange).toHaveBeenCalledTimes(1)
    expect(registeredCb).toBeTypeOf('function')

    await registeredCb!({ language: 'en-US', isFirstRun: false })
    expect(mockI18nChange).toHaveBeenCalledWith('en-US')
    expect(document.documentElement.lang).toBe('en-US')
  })

  it('#120: deleteTagGlobally 以 CONCURRENCY=4 受控并发执行，失败项通过 logger.warn 上报而非静默吞错', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const deleteTagGlobally = vi.fn(async (_dim: any, tagName: string) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 15))
      inFlight -= 1
      if (tagName === 'bad-tag') {
        throw new Error('delete failed')
      }
      return true
    })

    ;(window as any).electronAPI = {
      organizeBatch: {
        applyTags: vi.fn(async () => ({ successCount: 1 })),
        deleteTagGlobally
      },
      analyzedDirectory: {
        getDimensionGroups: vi.fn(async () => ({ groups: [] }))
      }
    }

    const { result } = renderHook(() =>
      useOrganizeExecution({
        allWorkspaceFiles: [],
        dimensionGroups: [],
        regenerateFiles: null,
        toOrganizeFiles: [{ id: 1, path: 'D:\\a.txt', name: 'a.txt' } as any],
        organizeMode: 'tags' as any,
        options: { allowCreateNew: false },
        isGeneratingTree: false,
        organizeCapacityLimit: 1000,
        bypassCapacityLimit: false,
        displayTree: [],
        currentVDir: null,
        isSavedRef: { current: false },
        loadFilesToOrganize: vi.fn(async () => {}),
        loadVirtualDirectories: vi.fn(async () => {}),
        resetOrganizeState: vi.fn(),
        isRegenerate: false,
        isRegenerateFree: false,
        setShowRegenerateFirecoreConfirm: vi.fn(),
        setCurrentVDir: vi.fn()
      } as any)
    )

    const removeTags = Array.from({ length: 7 }, (_, i) => ({
      dimensionCode: i === 2 ? 28 : 4,
      tagName: i === 2 ? 'bad-tag' : `tag-${i}`
    }))

    await act(async () => {
      await result.current.saveBatchTags({
        addTags: [],
        removeTags
      } as any)
    })

    expect(deleteTagGlobally).toHaveBeenCalledTimes(7)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(mockLoggerWarn).toHaveBeenCalled()
  })

  it('#125: 非音视频工作流灰显语音听写滑块并展示静态大白话提示（不卸载 DOM，零黑话）；音视频工作流不灰显', () => {
    usePluginCenterStore.setState({
      modules: [
        {
          id: 'engine_gemma_unified',
          name: '全能视觉引擎',
          capability_slot: 'base_embedding',
          install_state: 'active'
        } as any
      ]
    })

    const docOnlyWorkspace: any = {
      id: 101,
      name: '文档库',
      path: 'D:\\Docs',
      whitelist_patterns: JSON.stringify(['.pdf', '.docx', '.md']),
      workspace_config: JSON.stringify({
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 2,
        customExcludeRules: [],
        customIncludeRules: [],
        workflowPluginDefaults: [],
        baseAIConfig: {
          analysisMode: 'full',
          videoAnalyzeDurationSec: 1800,
          videoQuotaMax: 60,
          videoCutSensitivity: 'medium',
          videoSoftTokenBudget: 48,
          videoAsrDurationSec: 30,
          audioAnalysisDurationSec: 60,
          enableImageOcr: true,
          ocrModelSize: 'tiny',
          maxContentSizeKb: 4096,
          extractPages: 3,
          maxDocumentOcrItems: 3,
          enableOfficeCover: false,
          reuseBasicAnalysisData: true,
          clipTextEnabled: true
        }
      })
    }

    expect(
      detectNonAudioVideoWorkflow(docOnlyWorkspace, JSON.parse(docOnlyWorkspace.workspace_config))
    ).toBe(true)

    const { container, unmount } = render(<BasicAIEngineTab workspace={docOnlyWorkspace} />)
    fireEvent.click(screen.getByText('展开微调'))

    const hint = screen.getByTestId('non-av-workflow-asr-hint')
    expect(hint).toBeInTheDocument()
    expect(hint.textContent).toContain('当前工作流暂不包含音视频文件')
    expect(hint.textContent).not.toMatch(FORBIDDEN_JARGON_RE)

    const slidersContainer = screen.getByTestId('asr-sliders-container')
    expect(slidersContainer.className).toContain('opacity-50')
    // DOM 节点保留不卸载
    expect(screen.getByTestId('video-asr-cap-track')).toBeInTheDocument()
    expect(screen.getByTestId('audio-analysis-cap-track')).toBeInTheDocument()
    expect(container.textContent ?? '').not.toMatch(FORBIDDEN_JARGON_RE)
    unmount()

    // 命中音视频扩展名时不灰显提示
    const videoWorkspace = {
      ...docOnlyWorkspace,
      whitelist_patterns: JSON.stringify(['.pdf', '.mp4'])
    }
    expect(
      detectNonAudioVideoWorkflow(videoWorkspace, JSON.parse(videoWorkspace.workspace_config))
    ).toBe(false)

    // 工作流默认启用 asr_sensevoice_onnx 时不灰显提示
    const asrDefaultConfig = {
      ...JSON.parse(docOnlyWorkspace.workspace_config),
      workflowPluginDefaults: ['asr_sensevoice_onnx']
    }
    expect(detectNonAudioVideoWorkflow(docOnlyWorkspace, asrDefaultConfig)).toBe(false)
  })
})
