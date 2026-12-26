/**
 * DirectoryProcessor 展开目录工作区准入校验回归测试
 *
 * 验证：
 * 1. expandDirectoryToQueue 在批量写入 workspace_files 与调用 addItems 前执行 workspaceAdmissionService.shouldAdmitFile；
 * 2. 非工作区纳管文件（例如白名单外的 .txt）既不会写入 workspace_files，也不会进入 addItems，避免污染数据库引发 IdleBackfill 空转；
 * 3. 准入校验抛出异常时记录告警日志并安全回退放行（不静默吞错）。
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@app/electron/config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => 'zh-CN'
    })
  }
}))

vi.mock('../../adapters', () => ({
  createCoreEngineAdapters: vi.fn()
}))

vi.mock('../user-tier/quota-checker-proxy', () => ({
  quotaChecker: { checkQuota: vi.fn() }
}))

vi.mock('../system/workspace-analysis-context', () => ({
  resolveUnitRecognitionConfigForPath: vi.fn()
}))

vi.mock('../filesystem/directory-context-service', () => ({
  DirectoryContextService: class {}
}))

const {
  mockFindRootWorkspaceDirectory,
  mockUpsertPreparedFilesBatch,
  mockAddDirectory,
  mockShouldAdmitFile
} = vi.hoisted(() => ({
  mockFindRootWorkspaceDirectory: vi.fn(),
  mockUpsertPreparedFilesBatch: vi.fn(),
  mockAddDirectory: vi.fn(),
  mockShouldAdmitFile: vi.fn()
}))

vi.mock('../../database/database-service', () => ({
  databaseService: {
    db: null,
    findRootWorkspaceDirectory: mockFindRootWorkspaceDirectory,
    upsertPreparedFilesBatch: mockUpsertPreparedFilesBatch,
    addDirectory: mockAddDirectory
  }
}))

vi.mock('../../database/database-service/query-proxy', () => ({
  getJ13WorkspaceGeneration: vi.fn(() => 1)
}))

vi.mock('../../workspace/workspace-admission-service', () => ({
  workspaceAdmissionService: {
    shouldAdmitFile: mockShouldAdmitFile
  }
}))

import { logger } from '@firefly/shared'
import { DirectoryProcessor } from '../directory-processor'
import type { EnqueueInput } from '../types'

describe('DirectoryProcessor.expandDirectoryToQueue 工作区准入把关', () => {
  let tmpDir: string
  let warnSpy: ReturnType<typeof vi.spyOn>
  let infoSpy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    vi.clearAllMocks()
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {})
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ff-dir-proc-admit-'))
    mockFindRootWorkspaceDirectory.mockResolvedValue({ id: 6, path: tmpDir })
    mockUpsertPreparedFilesBatch.mockResolvedValue([])
    mockAddDirectory.mockResolvedValue(101)
  })

  afterEach(async () => {
    warnSpy.mockRestore()
    infoSpy.mockRestore()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('非准入文件不写入 workspace_files 也不入队，准入文件与子目录正常落库入队', async () => {
    await fs.writeFile(path.join(tmpDir, 'novel.txt'), 'hello')
    await fs.writeFile(path.join(tmpDir, 'cover.jpg'), 'img')
    await fs.mkdir(path.join(tmpDir, 'sub_chapter'))

    // 模拟 cloud-drive-downloads 白名单：放行目录与 .jpg，拦截 .txt
    mockShouldAdmitFile.mockImplementation((_wsId: number, filePath: string, isDir: boolean) => {
      if (isDir) return true
      return filePath.toLowerCase().endsWith('.jpg')
    })

    const addedBatches: EnqueueInput[][] = []
    const processor = new DirectoryProcessor(
      () => ({
        unitRecognitionService: undefined,
        directoryContextService: undefined,
        errorRecoveryConfig: { maxRetries: 1, retryDelayMs: 10 },
        ignoreRules: []
      }),
      vi.fn(),
      vi.fn(),
      async (inputs: EnqueueInput[]) => {
        addedBatches.push(inputs)
      },
      vi.fn()
    )

    await (processor as any).expandDirectoryToQueue(tmpDir, false)

    // 1. upsertPreparedFilesBatch 仅收到 cover.jpg，不含 novel.txt
    expect(mockUpsertPreparedFilesBatch).toHaveBeenCalledTimes(1)
    const upsertedPaths = mockUpsertPreparedFilesBatch.mock.calls[0][0].map(
      (item: { filePath: string }) => path.basename(item.filePath)
    )
    expect(upsertedPaths).toEqual(['cover.jpg'])

    // 2. addItems 仅收到 cover.jpg 与 sub_chapter，不含 novel.txt
    expect(addedBatches).toHaveLength(1)
    const enqueuedNames = addedBatches[0].map(i => i.name).sort()
    expect(enqueuedNames).toEqual(['cover.jpg', 'sub_chapter'])

    // 3. 记录跳过日志，便于线上排障
    expect(infoSpy).toHaveBeenCalled()
  })

  it('准入校验抛错时记录 warn 日志并回退放行', async () => {
    await fs.writeFile(path.join(tmpDir, 'fallback.txt'), 'hello')
    mockShouldAdmitFile.mockImplementation(() => {
      throw new Error('admission db unavailable')
    })

    const addedBatches: EnqueueInput[][] = []
    const processor = new DirectoryProcessor(
      () => ({
        unitRecognitionService: undefined,
        directoryContextService: undefined,
        errorRecoveryConfig: { maxRetries: 1, retryDelayMs: 10 },
        ignoreRules: []
      }),
      vi.fn(),
      vi.fn(),
      async (inputs: EnqueueInput[]) => {
        addedBatches.push(inputs)
      },
      vi.fn()
    )

    await (processor as any).expandDirectoryToQueue(tmpDir, false)

    expect(warnSpy).toHaveBeenCalled()
    expect(addedBatches).toHaveLength(1)
    expect(addedBatches[0].map(i => i.name)).toEqual(['fallback.txt'])
  })
})
