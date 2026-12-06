import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { logger } from '@firefly/shared'
import { getDirectoryContextMockResultFromDB } from '../directory-context-test-mock'
import {
  MockDbHelper,
  getDimensionMockResultFromDB
} from '../../../../../pro/packages/core-engine/src/services/dimension-analyzer/mock-db-helper'
import { getQualityScoringMockResultFromDB } from '../../../../../pro/packages/core-engine/src/services/quality-scoring-test-mock'

describe('TEST_MOCK_DB_PATH 三处测试桩 DCE 隔离与生产态门控 (Slice 4)', () => {
  const originalAppEnv = process.env.APP_ENV
  const originalNodeEnv = process.env.NODE_ENV
  const originalMockDbPath = process.env.TEST_MOCK_DB_PATH
  const hadOriginalIsProd = Object.prototype.hasOwnProperty.call(globalThis, '__IS_PROD__')
  const originalIsProd = (globalThis as any).__IS_PROD__
  const hadOriginalE2e = Object.prototype.hasOwnProperty.call(globalThis, '__FF_E2E__')
  const originalE2e = (globalThis as any).__FF_E2E__

  afterEach(() => {
    vi.restoreAllMocks()
    if (originalAppEnv === undefined) delete process.env.APP_ENV
    else process.env.APP_ENV = originalAppEnv

    if (originalNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = originalNodeEnv

    if (originalMockDbPath === undefined) delete process.env.TEST_MOCK_DB_PATH
    else process.env.TEST_MOCK_DB_PATH = originalMockDbPath

    if (hadOriginalIsProd) (globalThis as any).__IS_PROD__ = originalIsProd
    else delete (globalThis as any).__IS_PROD__

    if (hadOriginalE2e) (globalThis as any).__FF_E2E__ = originalE2e
    else delete (globalThis as any).__FF_E2E__
  })

  it('生产构建（__IS_PROD__=true, __FF_E2E__=false）即使注入 APP_ENV=test/NODE_ENV=test/TEST_MOCK_DB_PATH 也全部返回 null', async () => {
    process.env.APP_ENV = 'test'
    process.env.NODE_ENV = 'test'
    process.env.TEST_MOCK_DB_PATH = __filename
    ;(globalThis as any).__IS_PROD__ = true
    ;(globalThis as any).__FF_E2E__ = false

    const sharedDebugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    const sharedWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const stubLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    } as any

    const [dirRes, scoreRes, dimFnRes, dimClsRes] = await Promise.all([
      getDirectoryContextMockResultFromDB('D:\\ws\\docs'),
      getQualityScoringMockResultFromDB(stubLogger, 'D:\\ws\\a.pdf'),
      getDimensionMockResultFromDB(stubLogger, 'D:\\ws\\a.pdf'),
      new MockDbHelper(stubLogger).getMockResultFromDB('D:\\ws\\a.pdf')
    ])

    expect(dirRes).toBeNull()
    expect(scoreRes).toBeNull()
    expect(dimFnRes).toBeNull()
    expect(dimClsRes).toBeNull()
    expect(sharedDebugSpy).not.toHaveBeenCalled()
    expect(sharedWarnSpy).not.toHaveBeenCalled()
    expect(stubLogger.info).not.toHaveBeenCalled()
    expect(stubLogger.warn).not.toHaveBeenCalled()
  })

  it('非测试且非 E2E 环境下全部返回 null 且不触发日志/SQLite 打开', async () => {
    process.env.APP_ENV = 'production'
    process.env.NODE_ENV = 'production'
    process.env.TEST_MOCK_DB_PATH = __filename
    ;(globalThis as any).__IS_PROD__ = false
    ;(globalThis as any).__FF_E2E__ = false

    const sharedDebugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    const sharedWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const stubLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    } as any

    expect(await getDirectoryContextMockResultFromDB('D:\\ws\\docs')).toBeNull()
    expect(await getQualityScoringMockResultFromDB(stubLogger, 'D:\\ws\\a.pdf')).toBeNull()
    expect(await getDimensionMockResultFromDB(stubLogger, 'D:\\ws\\a.pdf')).toBeNull()
    expect(await new MockDbHelper(stubLogger).getMockResultFromDB('D:\\ws\\a.pdf')).toBeNull()
    expect(sharedDebugSpy).not.toHaveBeenCalled()
    expect(sharedWarnSpy).not.toHaveBeenCalled()
    expect(stubLogger.info).not.toHaveBeenCalled()
    expect(stubLogger.warn).not.toHaveBeenCalled()
  })

  it('打包态 E2E 构建（__IS_PROD__=true, __FF_E2E__=true）正确放行进入模拟库路径检查', async () => {
    process.env.APP_ENV = 'production'
    process.env.NODE_ENV = 'production'
    process.env.TEST_MOCK_DB_PATH = path.join(__dirname, '__non_existent_mock_db__.sqlite')
    ;(globalThis as any).__IS_PROD__ = true
    ;(globalThis as any).__FF_E2E__ = true

    const stubLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    } as any

    const res = await getDimensionMockResultFromDB(stubLogger, 'D:\\ws\\a.pdf')
    expect(res).toBeNull()
    expect(stubLogger.warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('[测试模式] 模拟数据库不存在')
    )
  })

  it('业务主类源码零 TEST_MOCK_DB_PATH 与 getMockResultFromDB 残留，且均带 __IS_PROD__/__FF_E2E__ 守卫', () => {
    const dirCtxSrc = fs.readFileSync(
      path.resolve(__dirname, '../directory-context-service.ts'),
      'utf8'
    )
    const qualitySrc = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../../../pro/packages/core-engine/src/services/quality-scoring-service.ts'
      ),
      'utf8'
    )
    const dimIdxSrc = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../../../pro/packages/core-engine/src/services/dimension-analyzer/index.ts'
      ),
      'utf8'
    )

    expect(dirCtxSrc).not.toContain('TEST_MOCK_DB_PATH')
    expect(dirCtxSrc).not.toContain('getMockResultFromDB')
    expect(dirCtxSrc).toContain('__IS_PROD__')
    expect(dirCtxSrc).toContain('__FF_E2E__')

    expect(qualitySrc).not.toContain('TEST_MOCK_DB_PATH')
    expect(qualitySrc).not.toContain('getMockResultFromDB')
    expect(qualitySrc).toContain('__IS_PROD__')
    expect(qualitySrc).toContain('__FF_E2E__')

    expect(dimIdxSrc).not.toContain('TEST_MOCK_DB_PATH')
    expect(dimIdxSrc).not.toContain('new MockDbHelper')
    expect(dimIdxSrc).not.toContain('export { MockDbHelper')
    expect(dimIdxSrc).toContain('__IS_PROD__')
    expect(dimIdxSrc).toContain('__FF_E2E__')
  })
})
