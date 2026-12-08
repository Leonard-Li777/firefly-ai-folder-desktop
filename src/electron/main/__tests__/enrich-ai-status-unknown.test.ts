// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  snapshotModel: null as string | null,
  snapshotBackend: 'cpu' as string | null,
  fetchModelMeta: vi.fn(),
  resolveFriendlyModelName: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/mock/user/data'),
    getAppPath: vi.fn(() => '/mock/app'),
    isPackaged: false
  },
  powerMonitor: {
    on: vi.fn(),
    off: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  net: {
    isOnline: vi.fn(() => true)
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

vi.mock('@/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn((key: string) => {
        if (key === 'DEFAULT_LANGUAGE') return 'zh-CN'
        if (key === 'AI_SERVICE_MODE') return 'local'
        if (key === 'AI_ENGINE') return 'llamacpp'
        return undefined
      }),
      onConfigChange: vi.fn(() => () => {})
    })
  }
}))

vi.mock('@/electron/runtime-services/system/hardware-detection-service', () => ({
  hardwareDetectionService: {
    detectSystemResources: vi.fn().mockResolvedValue({ gpus: [] }),
    getBestAccelerationTier: vi.fn().mockResolvedValue('cpu')
  }
}))

vi.mock('@/electron/runtime-services/system/license-service', () => ({
  LicenseService: {
    getInstance: () => ({
      checkLicenseStatus: vi.fn().mockResolvedValue({ status: 'AUTHORIZED' })
    })
  },
  LicenseStatus: {
    AUTHORIZED: 'AUTHORIZED'
  }
}))

vi.mock('@/electron/runtime-services/engine-bridge', () => ({
  engineBridgeService: {
    subscribe: vi.fn(() => () => {}),
    getSnapshot: () => ({
      model: mockState.snapshotModel,
      backend: mockState.snapshotBackend
    }),
    fetchModelMeta: (...args: any[]) => mockState.fetchModelMeta(...args),
    resolveFriendlyModelName: (...args: any[]) => mockState.resolveFriendlyModelName(...args)
  }
}))

import { logger } from '@firefly/shared'
import { enrichAIStatus, clearEnrichCache } from '@/electron/main/utils'

describe('Ticket 05 · P2-3b enrichAIStatus 占位名降噪与防误缓存 (AC-7b)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearEnrichCache()
    mockState.snapshotModel = null
    mockState.snapshotBackend = 'cpu'
    mockState.fetchModelMeta
      .mockReset()
      .mockResolvedValue([{ id: 'qwen2.5-7b', name: 'Qwen2.5 7B', totalSize: '4.5GB' }])
    mockState.resolveFriendlyModelName.mockReset().mockReturnValue(null)
  })

  it('AC-7b: 传入 unknown / " UNKNOWN " / "   " 时 WARN = 0、不触发元数据查表且不写入 30s 缓存', async () => {
    for (const rawName of ['unknown', ' UNKNOWN ', '   ']) {
      const res = await enrichAIStatus({
        modelMode: 'local',
        modelName: rawName,
        status: 'ready'
      })
      // 原展示字段不被擅自改写
      expect(res.modelName).toBe(rawName)
    }

    expect(logger.warn).not.toHaveBeenCalled()
    expect(mockState.fetchModelMeta).not.toHaveBeenCalled()

    // 验证未被写入 30s 缓存：同一 infoKey 再次传入 'unknown' 时仍会重新走短路逻辑而非命中缓存
    vi.mocked(logger.debug).mockClear()
    await enrichAIStatus({
      modelMode: 'local',
      modelName: 'unknown',
      status: 'ready'
    })
    expect(logger.debug).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('跳过元数据匹配与缓存')
    )
    expect(mockState.fetchModelMeta).not.toHaveBeenCalled()

    // 当快照模型就绪时，应重新查表并返回真实模型名
    mockState.snapshotModel = 'qwen2.5-7b'
    const resolved = await enrichAIStatus({
      modelMode: 'local',
      modelName: 'unknown',
      status: 'ready'
    })
    expect(mockState.fetchModelMeta).toHaveBeenCalledTimes(1)
    expect(resolved.modelName).toBe('Qwen2.5 7B')
    expect(logger.warn).not.toHaveBeenCalled()
  })
})
