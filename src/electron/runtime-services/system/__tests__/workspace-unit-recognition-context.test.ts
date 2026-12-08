import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_UNBOUND_AI_CONFIG } from '@firefly/types'

const mockConfigValues: Record<string, unknown> = {}
const mockFindRootWorkspaceDirectory = vi.fn()
const mockGetWorkspaceConfig = vi.fn()

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => mockConfigValues[key],
      on: vi.fn()
    })
  }
}))

vi.mock('../../database/database-service', () => ({
  databaseService: {
    db: null,
    findRootWorkspaceDirectory: (...args: unknown[]) => mockFindRootWorkspaceDirectory(...args),
    getWorkspaceConfig: (...args: unknown[]) => mockGetWorkspaceConfig(...args)
  }
}))

vi.mock('../llm/llm-gateway-service', () => ({
  llmGatewayService: {
    getSnapshot: () => ({ effectiveMode: 'local' })
  }
}))

vi.mock('./modular-resource-service', () => ({
  modularResourceService: {
    listModules: () => [],
    getActiveModuleBySlot: () => null
  }
}))

vi.mock('../user-tier/user-tier-service', () => ({
  userTierService: {
    getCachedData: () => null,
    getProfile: async () => null
  }
}))

vi.mock('./libreoffice-detector', () => ({
  libreOfficeDetector: {
    detectLibreOffice: async () => ({ installed: false })
  }
}))

import { WorkspaceRuntimeContextService } from '../workspace-runtime-context-service'
import { resolveUnitRecognitionConfigForPath } from '../workspace-analysis-context'

describe('最小单元识别运行时解析与三层优先级', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    for (const key of Object.keys(mockConfigValues)) {
      delete mockConfigValues[key]
    }
    WorkspaceRuntimeContextService.resetForTest()
  })

  afterEach(() => {
    WorkspaceRuntimeContextService.resetForTest()
  })

  it('getRuntimeContext 无需等待异步 refresh 即可同步读取 ConfigOrchestrator 最新全局值', () => {
    mockConfigValues.ENABLE_UNIT_RECOGNITION = true
    mockConfigValues.UNIT_RECOGNITION_PROMPT = '  全局数字后缀规则  '

    const svc = WorkspaceRuntimeContextService.getInstance()
    const ctx = svc.getRuntimeContext()

    expect(ctx.globalEnableUnitRecognition).toBe(true)
    expect(ctx.globalUnitRecognitionPrompt).toBe('全局数字后缀规则')
  })

  it('无工作区归属路径统一走 resolveWorkspaceEffectiveConfig(null) 实时读取全局默认', async () => {
    mockFindRootWorkspaceDirectory.mockResolvedValue(null)
    mockConfigValues.ENABLE_UNIT_RECOGNITION = true
    mockConfigValues.UNIT_RECOGNITION_PROMPT = '全局未归属路径提示词'

    const res = await resolveUnitRecognitionConfigForPath('D:/outside/dir')
    expect(res).toEqual({
      enableUnitRecognition: true,
      unitRecognitionPrompt: '全局未归属路径提示词'
    })
  })

  it('未绑定工作流的目录动态继承全局开关与全局提示词，且支持目录覆盖', async () => {
    mockFindRootWorkspaceDirectory.mockResolvedValue({ id: 7 })
    mockConfigValues.ENABLE_UNIT_RECOGNITION = true
    mockConfigValues.UNIT_RECOGNITION_PROMPT = '全局默认提示词'
    mockGetWorkspaceConfig.mockResolvedValue({
      status: 'ready',
      presetVersion: 4,
      policyVersion: 1,
      baseAIConfig: { ...DEFAULT_UNBOUND_AI_CONFIG },
      overrides: {},
      configuredAt: Date.now()
    })

    const inherited = await resolveUnitRecognitionConfigForPath('D:/unbound/sub')
    expect(inherited).toEqual({
      enableUnitRecognition: true,
      unitRecognitionPrompt: '全局默认提示词'
    })

    // 目录覆盖关闭开关时，提示词级联失效为空串
    mockGetWorkspaceConfig.mockResolvedValue({
      status: 'ready',
      presetVersion: 4,
      policyVersion: 2,
      baseAIConfig: { ...DEFAULT_UNBOUND_AI_CONFIG },
      overrides: { enableUnitRecognition: false },
      configuredAt: Date.now()
    })

    const overriddenOff = await resolveUnitRecognitionConfigForPath('D:/unbound/sub')
    expect(overriddenOff).toEqual({
      enableUnitRecognition: false,
      unitRecognitionPrompt: ''
    })
  })

  it('已绑定工作流的目录不回显/不回退全局提示词，仅按工作流默认与目录覆盖生效', async () => {
    mockFindRootWorkspaceDirectory.mockResolvedValue({ id: 12 })
    mockConfigValues.ENABLE_UNIT_RECOGNITION = false
    mockConfigValues.UNIT_RECOGNITION_PROMPT = '全局提示词不应泄漏到绑定工作流'
    mockGetWorkspaceConfig.mockResolvedValue({
      status: 'ready',
      workflowId: 'wf_photo_gallery',
      presetVersion: 4,
      policyVersion: 1,
      baseAIConfig: {
        ...DEFAULT_UNBOUND_AI_CONFIG,
        enableUnitRecognition: true,
        unitRecognitionPrompt: ''
      },
      overrides: {},
      configuredAt: Date.now()
    })

    const boundDefault = await resolveUnitRecognitionConfigForPath('D:/photos/trip')
    expect(boundDefault).toEqual({
      enableUnitRecognition: true,
      unitRecognitionPrompt: ''
    })

    // 目录自定义覆盖提示词时优先生效
    mockGetWorkspaceConfig.mockResolvedValue({
      status: 'ready',
      workflowId: 'wf_photo_gallery',
      presetVersion: 4,
      policyVersion: 2,
      baseAIConfig: {
        ...DEFAULT_UNBOUND_AI_CONFIG,
        enableUnitRecognition: true,
        unitRecognitionPrompt: ''
      },
      overrides: { unitRecognitionPrompt: '按拍摄日期聚合相册' },
      configuredAt: Date.now()
    })

    const boundOverride = await resolveUnitRecognitionConfigForPath('D:/photos/trip')
    expect(boundOverride).toEqual({
      enableUnitRecognition: true,
      unitRecognitionPrompt: '按拍摄日期聚合相册'
    })
  })
})
