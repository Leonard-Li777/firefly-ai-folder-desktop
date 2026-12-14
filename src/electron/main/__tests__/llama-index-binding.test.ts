// @vitest-environment node
import { EventEmitter } from 'node:events'
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  aiServiceMode: 'local',
  skipAiInTest: false,
  intentMode: 'language' as 'language' | 'vision' | null,
  ensureModeResult: { ok: true }
}))

const mockEnsureMode = vi.hoisted(() => vi.fn(async () => mockState.ensureModeResult))
const mockOnConfigChange = vi.hoisted(() => vi.fn())
const mockDetermineIntentMode = vi.hoisted(() => vi.fn(() => mockState.intentMode))
const mockHandleError = vi.hoisted(() => vi.fn(async () => {}))
const mockCreateAIError = vi.hoisted(() => vi.fn((code, message) => ({ code, message })))

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/mock-user-data',
    isPackaged: false,
    getVersion: () => '4.1.2'
  },
  BrowserWindow: {
    getAllWindows: () => []
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<any>()
  return {
    ...actual,
    shouldSkipAIServiceInTest: () => mockState.skipAiInTest,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

vi.mock('../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => (key === 'AI_SERVICE_MODE' ? mockState.aiServiceMode : ''),
      onConfigChange: mockOnConfigChange
    })
  }
}))

vi.mock('../../runtime-services/engine-bridge', () => ({
  engineBridgeService: {
    ensureMode: mockEnsureMode
  }
}))

vi.mock('../../runtime-services/analysis-queue-service', () => ({
  analysisQueueService: {
    determineIntentMode: mockDetermineIntentMode
  }
}))

vi.mock('../../runtime-services/ai/ai-error-handler', () => ({
  aiErrorHandler: {
    createAIError: mockCreateAIError,
    handleError: mockHandleError
  }
}))

vi.mock('../../runtime-services/database/database-service', () => ({
  databaseService: { db: null }
}))

vi.mock('../../runtime-services/user-tier/user-tier-service', () => ({
  userTierService: { getCachedData: () => null }
}))

vi.mock('../utils', () => ({
  enrichAIStatus: vi.fn(async (s: any) => s),
  clearEnrichCache: vi.fn()
}))

import { ensureLlamaIndexServiceBound } from '../initialization'

function createStubLlamaIndexService() {
  const emitter = new EventEmitter()
  let ensureHandler: (() => Promise<boolean>) | null = null
  const setEnsureLocalServerHandler = vi.fn((fn: () => Promise<boolean>) => {
    ensureHandler = fn
  })
  const onStatusChange = vi.fn()

  return Object.assign(emitter, {
    setEnsureLocalServerHandler,
    onStatusChange,
    getEnsureHandler: () => ensureHandler
  })
}

describe('ensureLlamaIndexServiceBound (Split-init 钩子幂等绑定回归)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockState.aiServiceMode = 'local'
    mockState.skipAiInTest = false
    mockState.intentMode = 'language'
    mockState.ensureModeResult = { ok: true }
  })

  it('首次绑定注册 setEnsureLocalServerHandler / onStatusChange / onConfigChange，且重复调用对同实例保持幂等', async () => {
    const stub = createStubLlamaIndexService()

    // 模拟 Split Critical 阶段先绑定，随后 initializeFullServices() / IPC 懒创建再次调用
    ensureLlamaIndexServiceBound(stub as any)
    ensureLlamaIndexServiceBound(stub as any)
    ensureLlamaIndexServiceBound(stub as any)

    expect(stub.setEnsureLocalServerHandler).toHaveBeenCalledTimes(1)
    expect(stub.onStatusChange).toHaveBeenCalledTimes(1)
    expect(mockOnConfigChange).toHaveBeenCalledTimes(1)
    expect(stub.listenerCount('memory-cache-save')).toBe(1)
    expect(stub.listenerCount('error')).toBe(1)

    // 验证绑定的 ensureLocalServerHandler 能真正拉起 engineBridgeService.ensureMode
    const handler = stub.getEnsureHandler()
    expect(handler).toBeTypeOf('function')
    const ok = await handler!()
    expect(ok).toBe(true)
    expect(mockEnsureMode).toHaveBeenCalledWith('language', { force: true })
  })

  it('AI_SERVICE_MODE 为外置/云端禁用本地引擎模式时，ensureLocalServerHandler 返回 false 且不拉起引擎', async () => {
    mockState.aiServiceMode = 'cloud'
    const stub = createStubLlamaIndexService()

    ensureLlamaIndexServiceBound(stub as any)
    const ok = await stub.getEnsureHandler()!()

    expect(ok).toBe(false)
    expect(mockEnsureMode).not.toHaveBeenCalled()
  })

  it('新建实例可独立完成绑定，null/undefined 安全跳过', () => {
    ensureLlamaIndexServiceBound(null)
    ensureLlamaIndexServiceBound(undefined)

    const stubA = createStubLlamaIndexService()
    const stubB = createStubLlamaIndexService()

    ensureLlamaIndexServiceBound(stubA as any)
    ensureLlamaIndexServiceBound(stubB as any)

    expect(stubA.setEnsureLocalServerHandler).toHaveBeenCalledTimes(1)
    expect(stubB.setEnsureLocalServerHandler).toHaveBeenCalledTimes(1)
  })
})
