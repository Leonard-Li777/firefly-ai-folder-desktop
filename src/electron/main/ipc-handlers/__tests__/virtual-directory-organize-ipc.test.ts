import { describe, it, expect, vi, beforeEach } from 'vitest'

const { handlers, mockGenerateWithMeta, mockWithComputeYieldLease } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  mockGenerateWithMeta: vi.fn(),
  mockWithComputeYieldLease: vi.fn(async (_name: string, fn: () => Promise<any>) => fn())
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp')
  },
  powerMonitor: {
    on: vi.fn(),
    off: vi.fn()
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => Promise<any>) => {
      handlers.set(channel, handler)
    })
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: vi.fn(() => ({
      getValue: vi.fn(() => undefined),
      onValueChange: vi.fn(() => () => {})
    }))
  }
}))

vi.mock('@app/languages', () => ({
  t: (key: string, params?: Record<string, any>) => {
    if (!params) return key
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
      key
    )
  }
}))

vi.mock('../../state', () => ({
  virtualDirectoryService: {
    generateHACClusterSchemeWithMeta: mockGenerateWithMeta
  },
  organizeRealDirectoryService: {
    getWorkspaceAnalyzedFileCount: vi.fn(() => 618)
  }
}))

vi.mock('../../../runtime-services/analysis-queue-service', () => ({
  analysisQueueService: {
    withComputeYieldLease: mockWithComputeYieldLease
  }
}))

vi.mock('../../../runtime-services/database/database-service', () => ({
  databaseService: {
    getWorkspaceDirectoryByPath: vi.fn(() => ({ id: 1 })),
    ensureInitialized: vi.fn()
  }
}))

vi.mock('../../../runtime-services/user-tier/user-tier-service', () => ({
  userTierService: {}
}))

vi.mock('../../../runtime-services/filesystem/organize-vector-match-orchestrator', () => ({
  organizeVectorMatchOrchestrator: {}
}))

vi.mock(
  '../../../runtime-services/filesystem/virtual-directory-service/pan-cluster-persistence',
  () => ({
    upsertUserClusterOverride: vi.fn()
  })
)

vi.mock(
  '../../../runtime-services/filesystem/virtual-directory-service/tag-tree-query-dimension-tree',
  () => ({
    clearPanDimensionClusterCache: vi.fn()
  })
)

vi.mock('@firefly/core-engine', () => ({
  IdentityMatchService: vi.fn()
}))

import { registerVirtualDirectoryOrganizeIpc } from '../virtual-directory-organize-ipc'

const FORBIDDEN_JARGON_RE = /向量|JIT|嵌入|缓存|Token|ONNX|IPC|profile/i

describe('virtual-directory-organize-ipc smart-cluster-hac 结构化失败透传契约', () => {
  beforeEach(() => {
    handlers.clear()
    mockGenerateWithMeta.mockReset()
    mockWithComputeYieldLease.mockClear()
    registerVirtualDirectoryOrganizeIpc()
  })

  it('jit_partial_timeout 失败时返回 success: false 并透传 failureReason/resumable/jitProgress 与零黑话 summary', async () => {
    mockGenerateWithMeta.mockResolvedValueOnce({
      ok: false,
      failureReason: 'jit_partial_timeout',
      resumable: true,
      jitProgress: { completed: 412, total: 618, remaining: 206 }
    })

    const handler = handlers.get('organize-real-directory/smart-cluster-hac')
    expect(handler).toBeDefined()

    const res = await handler!({}, { workspaceId: 1, prompt: '按项目归档' })

    expect(res.success).toBe(false)
    expect(res.failureReason).toBe('jit_partial_timeout')
    expect(res.resumable).toBe(true)
    expect(res.jitProgress).toEqual({ completed: 412, total: 618, remaining: 206 })
    expect(res.directories).toEqual([])
    expect(res.summary).toContain('412/618')
    expect(res.summary).toContain('206')
    expect(res.summary).not.toMatch(FORBIDDEN_JARGON_RE)
  })

  it('client_timeout 失败时返回 success: false、resumable: true 且文案零黑话', async () => {
    mockGenerateWithMeta.mockResolvedValueOnce({
      ok: false,
      failureReason: 'client_timeout',
      resumable: true
    })

    const handler = handlers.get('organize-real-directory/smart-cluster-hac')!
    const res = await handler({}, { workspaceId: 1 })

    expect(res.success).toBe(false)
    expect(res.failureReason).toBe('client_timeout')
    expect(res.resumable).toBe(true)
    expect(res.directories).toEqual([])
    expect(res.summary).not.toMatch(FORBIDDEN_JARGON_RE)
  })

  it('insufficient_files 与 engine_error 均绝不穿透为 success: true 且文案零黑话', async () => {
    const handler = handlers.get('organize-real-directory/smart-cluster-hac')!

    mockGenerateWithMeta.mockResolvedValueOnce({
      ok: false,
      failureReason: 'insufficient_files',
      resumable: false
    })
    const insufficientRes = await handler({}, { workspaceId: 1 })
    expect(insufficientRes.success).toBe(false)
    expect(insufficientRes.failureReason).toBe('insufficient_files')
    expect(insufficientRes.resumable).toBe(false)
    expect(insufficientRes.summary).not.toMatch(FORBIDDEN_JARGON_RE)

    mockGenerateWithMeta.mockResolvedValueOnce({
      ok: false,
      failureReason: 'engine_error',
      resumable: false
    })
    const engineErrRes = await handler({}, { workspaceId: 1 })
    expect(engineErrRes.success).toBe(false)
    expect(engineErrRes.failureReason).toBe('engine_error')
    expect(engineErrRes.resumable).toBe(false)
    expect(engineErrRes.summary).not.toMatch(FORBIDDEN_JARGON_RE)
  })
})
