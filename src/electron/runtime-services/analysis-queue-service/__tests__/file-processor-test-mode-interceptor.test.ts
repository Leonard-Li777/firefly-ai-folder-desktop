import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'D:\\tmp'),
    getAppPath: vi.fn(() => process.cwd()),
    getVersion: vi.fn(() => '1.0.0'),
    isPackaged: false
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    private _store: Record<string, any> = {}
    get(key: string, def?: any) {
      return this._store[key] ?? def
    }
    set(key: string, val: any) {
      this._store[key] = val
    }
  }
}))

const mockDbPrepare = vi.fn()
const mockAddDirectory = vi.fn(async () => 1)
const mockQueueFtsSync = vi.fn()

vi.mock('../../database/database-service', () => ({
  databaseService: {
    db: {
      prepare: (...args: any[]) => mockDbPrepare(...args)
    },
    addDirectory: (...args: any[]) => mockAddDirectory(...args)
  }
}))

vi.mock('../../config/config-db-manager', () => ({
  ConfigDbManager: {
    getInstance: () => ({
      getDimensionNameBlacklist: () => []
    })
  }
}))

vi.mock('../fts-sync-hooks', () => ({
  queueFtsSync: (...args: any[]) => mockQueueFtsSync(...args)
}))

vi.mock('../../analysis/analysis-ignore-service', () => ({
  loadIgnoreRules: vi.fn(() => []),
  shouldIgnoreFile: vi.fn(() => false)
}))

import { logger } from '@firefly/shared'
import { isTestMockEnvironment, applyMockResultImpl } from '../file-processor/test-mode-interceptor'
import { FileProcessor } from '../file-processor'

describe('file-processor test-mode-interceptor 双门禁与 DCE 隔离 (#17)', () => {
  const originalNodeEnv = process.env.NODE_ENV
  const originalMockPath = process.env.TEST_MOCK_JSON_PATH
  const hadOriginalE2e = Object.prototype.hasOwnProperty.call(globalThis, '__FF_E2E__')
  const originalE2e = (globalThis as any).__FF_E2E__
  const hadOriginalIsProd = Object.prototype.hasOwnProperty.call(globalThis, '__IS_PROD__')
  const originalIsProd = (globalThis as any).__IS_PROD__

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()

    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = originalNodeEnv
    }

    if (originalMockPath === undefined) {
      delete process.env.TEST_MOCK_JSON_PATH
    } else {
      process.env.TEST_MOCK_JSON_PATH = originalMockPath
    }

    if (hadOriginalE2e) {
      ;(globalThis as any).__FF_E2E__ = originalE2e
    } else {
      delete (globalThis as any).__FF_E2E__
    }

    if (hadOriginalIsProd) {
      ;(globalThis as any).__IS_PROD__ = originalIsProd
    } else {
      delete (globalThis as any).__IS_PROD__
    }
  })

  it('非测试且非 __FF_E2E__ 环境下，即使设置了 TEST_MOCK_JSON_PATH，isTestMockEnvironment() 返回 false', () => {
    process.env.NODE_ENV = 'production'
    process.env.TEST_MOCK_JSON_PATH = 'D:\\mock\\fixture.json'
    ;(globalThis as any).__FF_E2E__ = false

    expect(isTestMockEnvironment()).toBe(false)

    delete (globalThis as any).__FF_E2E__
    expect(isTestMockEnvironment()).toBe(false)
  })

  it('测试环境下配置非空 TEST_MOCK_JSON_PATH 时 isTestMockEnvironment() 返回 true，未配置或空白时返回 false', () => {
    process.env.NODE_ENV = 'test'
    ;(globalThis as any).__FF_E2E__ = false

    process.env.TEST_MOCK_JSON_PATH = 'D:\\mock\\fixture.json'
    expect(isTestMockEnvironment()).toBe(true)

    process.env.TEST_MOCK_JSON_PATH = '   '
    expect(isTestMockEnvironment()).toBe(false)

    delete process.env.TEST_MOCK_JSON_PATH
    expect(isTestMockEnvironment()).toBe(false)
  })

  it('非测试环境下若 __FF_E2E__ === true 且配置了 TEST_MOCK_JSON_PATH，isTestMockEnvironment() 返回 true', () => {
    process.env.NODE_ENV = 'production'
    process.env.TEST_MOCK_JSON_PATH = 'D:\\mock\\fixture.json'
    ;(globalThis as any).__FF_E2E__ = true

    expect(isTestMockEnvironment()).toBe(true)
  })

  it('非测试且非 __FF_E2E__ 环境下，applyMockResultImpl 返回 false、记录 warn 且绝不触发落库', async () => {
    process.env.NODE_ENV = 'production'
    process.env.TEST_MOCK_JSON_PATH = 'D:\\mock\\fixture.json'
    ;(globalThis as any).__FF_E2E__ = false

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const updateItemStatus = vi.fn()
    const mockDataRef = {
      current: {
        workspace_files: [{ name: 'sample.pdf', is_analyzed: 1, file_fingerprint: 'fp-1' }],
        files: [{ file_fingerprint: 'fp-1', smart_name: 'sample.pdf', size: 1024 }]
      }
    }

    const handled = await applyMockResultImpl(mockDataRef, 42, 'D:\\ws\\sample.pdf', 1, {
      getCachedIgnoreRules: () => [] as any,
      updateItemStatus
    })

    expect(handled).toBe(false)
    expect(warnSpy).toHaveBeenCalled()
    expect(mockDbPrepare).not.toHaveBeenCalled()
    expect(mockAddDirectory).not.toHaveBeenCalled()
    expect(mockQueueFtsSync).not.toHaveBeenCalled()
    expect(updateItemStatus).not.toHaveBeenCalled()
  })

  it('非测试且非 __FF_E2E__ 环境下，FileProcessor.applyMockResult 直接拦截返回 false 且不触发落库', async () => {
    process.env.NODE_ENV = 'production'
    process.env.TEST_MOCK_JSON_PATH = 'D:\\mock\\fixture.json'
    ;(globalThis as any).__FF_E2E__ = false

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const updateItemStatus = vi.fn()
    const processor = new FileProcessor(
      () => ({
        fileProcessor: undefined,
        dimensionAnalyzer: undefined,
        errorRecoveryConfig: {} as any
      }),
      updateItemStatus,
      vi.fn(),
      vi.fn(async () => ({})),
      vi.fn(() => 'mock-model'),
      vi.fn(async () => null)
    )

    const handled = await processor.applyMockResult(7, 'D:\\ws\\sample.pdf', 1)

    expect(handled).toBe(false)
    expect(warnSpy).toHaveBeenCalled()
    expect(mockDbPrepare).not.toHaveBeenCalled()
    expect(mockAddDirectory).not.toHaveBeenCalled()
    expect(mockQueueFtsSync).not.toHaveBeenCalled()
    expect(updateItemStatus).not.toHaveBeenCalled()
  })

  it('生产构建（__IS_PROD__=true, __FF_E2E__=false）即使注入 NODE_ENV=test 也彻底拦截且零落库', async () => {
    process.env.NODE_ENV = 'test'
    process.env.TEST_MOCK_JSON_PATH = 'D:\\mock\\fixture.json'
    ;(globalThis as any).__IS_PROD__ = true
    ;(globalThis as any).__FF_E2E__ = false

    expect(isTestMockEnvironment()).toBe(false)

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const updateItemStatus = vi.fn()
    const processor = new FileProcessor(
      () => ({
        fileProcessor: undefined,
        dimensionAnalyzer: undefined,
        errorRecoveryConfig: {} as any
      }),
      updateItemStatus,
      vi.fn(),
      vi.fn(async () => ({})),
      vi.fn(() => 'mock-model'),
      vi.fn(async () => null)
    )

    const handledByImpl = await applyMockResultImpl({ current: null }, 8, 'D:\\ws\\sample.pdf', 1, {
      getCachedIgnoreRules: () => [] as any,
      updateItemStatus
    })
    const handledByFacade = await processor.applyMockResult(8, 'D:\\ws\\sample.pdf', 1)

    expect(handledByImpl).toBe(false)
    expect(handledByFacade).toBe(false)
    expect(warnSpy).toHaveBeenCalledTimes(2)
    expect(mockDbPrepare).not.toHaveBeenCalled()
    expect(mockAddDirectory).not.toHaveBeenCalled()
    expect(mockQueueFtsSync).not.toHaveBeenCalled()
    expect(updateItemStatus).not.toHaveBeenCalled()
  })

  it('stage-persistence-helpers.ts 彻底零 applyMockResultImpl / TEST_MOCK_JSON_PATH 残留', () => {
    const helperPath = path.resolve(__dirname, '../file-processor/stage-persistence-helpers.ts')
    const helperSrc = fs.readFileSync(helperPath, 'utf8')
    expect(helperSrc).not.toContain('applyMockResultImpl')
    expect(helperSrc).not.toContain('TEST_MOCK_JSON_PATH')
  })
})
