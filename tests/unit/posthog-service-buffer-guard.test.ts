import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockAppState = { isPackaged: false }
const mockTierState: { cached: any } = { cached: null }
const mockPostHogCtor = vi.fn()
const mockShutdown = vi.fn().mockResolvedValue(undefined)
const mockCapture = vi.fn()
const mockCaptureException = vi.fn()

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return mockAppState.isPackaged
    }
  }
}))

vi.mock('posthog-node', () => ({
  PostHog: class MockPostHog {
    constructor(...args: any[]) {
      mockPostHogCtor(...args)
    }
    capture = mockCapture
    captureException = mockCaptureException
    shutdown = mockShutdown
  }
}))

vi.mock('../../src/electron/runtime-services/system/system-identity-service', () => ({
  SystemIdentityService: {
    getInstance: () => ({
      getMachineId: () => 'test-machine-id'
    })
  }
}))

vi.mock('../../src/electron/runtime-services/user-tier/user-tier-service', () => ({
  userTierService: {
    getCachedData: () => mockTierState.cached
  }
}))

vi.mock('@firefly/shared', () => ({
  LogCategory: { SYSTEM: 'SYSTEM' },
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}))

import {
  MAX_EARLY_BUFFER_SIZE,
  PostHogService
} from '../../src/electron/services/posthog-service'

describe('PostHogService earlyBuffer 防泄漏守卫 (AC-8)', () => {
  const savedEnv = { ...process.env }

  beforeEach(() => {
    vi.clearAllMocks()
    mockAppState.isPackaged = false
    mockTierState.cached = null
    delete process.env.VITE_POSTHOG_KEY
    delete process.env.POSTHOG_KEY
    delete process.env.ENABLE_POSTHOG
  })

  afterEach(() => {
    process.env = { ...savedEnv }
  })

  it('未初始化前 earlyBuffer 严格受 MAX_EARLY_BUFFER_SIZE (100) 硬上限保护', () => {
    const svc = new PostHogService()
    for (let i = 0; i < 150; i++) {
      svc.capture('pre_init_event', { idx: i })
    }
    expect(svc.getEarlyBufferLength()).toBe(MAX_EARLY_BUFFER_SIZE)
    expect(svc.getEarlyBufferLength()).toBe(100)
  })

  it('早退分支 1 (telemetry === false)：置位 disabled=true、清空 earlyBuffer，后续 500 次 capture 保持为 0', async () => {
    mockTierState.cached = { computed_limits: { telemetry: false } }
    const svc = new PostHogService()
    for (let i = 0; i < 20; i++) {
      svc.capture('early_ev', { i })
    }
    expect(svc.getEarlyBufferLength()).toBe(20)

    await svc.init()

    expect(svc.isDisabled()).toBe(true)
    expect(svc.getEarlyBufferLength()).toBe(0)
    for (let i = 0; i < 500; i++) {
      svc.capture('after_disable', { i })
      svc.captureException(new Error(`err_${i}`))
    }
    expect(svc.getEarlyBufferLength()).toBe(0)
    expect(mockCapture).not.toHaveBeenCalled()
  })

  it('早退分支 2a (缺 API Key)：置位 disabled=true、清空 earlyBuffer，后续 500 次 capture 保持为 0', async () => {
    const svc = new PostHogService()
    for (let i = 0; i < 15; i++) {
      svc.capture('early_ev', { i })
    }
    expect(svc.getEarlyBufferLength()).toBe(15)

    await svc.init()

    expect(svc.isDisabled()).toBe(true)
    expect(svc.getEarlyBufferLength()).toBe(0)
    for (let i = 0; i < 500; i++) {
      svc.capture('after_no_key', { i })
    }
    expect(svc.getEarlyBufferLength()).toBe(0)
  })

  it('早退分支 2b (非打包未启用 ENABLE_POSTHOG=true)：置位 disabled=true、清空 earlyBuffer，后续 500 次 capture 保持为 0', async () => {
    process.env.VITE_POSTHOG_KEY = 'phc_test_key'
    mockAppState.isPackaged = false
    const svc = new PostHogService()
    for (let i = 0; i < 10; i++) {
      svc.capture('early_ev', { i })
    }
    expect(svc.getEarlyBufferLength()).toBe(10)

    await svc.init()

    expect(svc.isDisabled()).toBe(true)
    expect(svc.getEarlyBufferLength()).toBe(0)
    for (let i = 0; i < 500; i++) {
      svc.capture('after_dev_disabled', { i })
    }
    expect(svc.getEarlyBufferLength()).toBe(0)
  })

  it('早退分支 3 (new PostHog 构造抛错 catch 分支)：置位 disabled=true、清空 earlyBuffer，后续 500 次 capture 保持为 0', async () => {
    process.env.VITE_POSTHOG_KEY = 'phc_test_key'
    process.env.ENABLE_POSTHOG = 'true'
    mockPostHogCtor.mockImplementation(() => {
      throw new Error('simulated posthog init failure')
    })

    const svc = new PostHogService()
    for (let i = 0; i < 12; i++) {
      svc.capture('early_ev', { i })
    }
    expect(svc.getEarlyBufferLength()).toBe(12)

    await svc.init()

    expect(svc.isDisabled()).toBe(true)
    expect(svc.getEarlyBufferLength()).toBe(0)
    for (let i = 0; i < 500; i++) {
      svc.capture('after_ctor_error', { i })
    }
    expect(svc.getEarlyBufferLength()).toBe(0)
  })
})
