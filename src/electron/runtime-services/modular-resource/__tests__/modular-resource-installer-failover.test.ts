/**
 * Ticket 02: modular-resource-installer CHECKSUM_MISMATCH 精准归因与快速切源单元测试
 * 覆盖 Spec v1.7 §2.2 / §3.4 / AC-2 全部切源、续传、混下与单源兜底场景
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { logger } from '@firefly/shared'
import { mrInstallerDownloadAndInstallSingleResource } from '../modular-resource-installer'
import type { VerifiedDownloadResult } from '../../system/file-download-service'

describe('Ticket 02: modular-resource-installer CHECKSUM_MISMATCH 快速切源 (AC-2)', () => {
  let tmpRoot: string
  let archiveDir: string
  let targetDir: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-mr-failover-'))
    archiveDir = path.join(tmpRoot, 'archives')
    targetDir = path.join(tmpRoot, 'modules', '_shared', 'test-res')
    fs.mkdirSync(archiveDir, { recursive: true })
    fs.mkdirSync(targetDir, { recursive: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {}
  })

  function createMockHost(overrides: {
    downloadWithFixedBlocks?: ReturnType<typeof vi.fn>
    downloadWithVerification: ReturnType<typeof vi.fn>
  }) {
    const flushProgress = vi.fn()
    const recordDownloadProgress = vi.fn()
    const markVerifiedSync = vi.fn()
    const updateHeadersSync = vi.fn()
    const archivePath = path.join(archiveDir, 'payload.bin')

    const host = {
      getDao: () => ({
        resources: {
          markVerifiedSync,
          updateHeadersSync
        }
      }),
      resolveDownloadArchivePath: () => archivePath,
      resolvePhysicalPath: () => targetDir,
      getBaseDir: () => tmpRoot,
      getPluginsRootDir: () => path.join(tmpRoot, 'modules'),
      flushProgress,
      recordDownloadProgress,
      sourceRouter: undefined,
      transport: undefined,
      repairPendingResources: new Set<string>(),
      fastReadySnapshot: new Map<string, any>(),
      downloadService: {
        downloadWithFixedBlocks: overrides.downloadWithFixedBlocks,
        downloadWithVerification: overrides.downloadWithVerification
      }
    }

    return {
      host,
      archivePath,
      flushProgress,
      recordDownloadProgress,
      markVerifiedSync,
      updateHeadersSync
    }
  }

  function createTaskAndSpec(urls: string[], expectedBytes = 8 * 1024 * 1024) {
    const task: any = {
      resource_id: 'custom-test-resource',
      asset_name: 'payload.bin',
      target_local_path: 'modules/_shared/test-res',
      active_source_key: 'auto',
      active_url: urls[0],
      expected_bytes: expectedBytes,
      expected_sha256: 'a'.repeat(64),
      downloaded_bytes: 0,
      etag: null
    }
    const spec: any = {
      resource_id: 'custom-test-resource',
      asset_name: 'payload.bin',
      target_local_path: 'modules/_shared/test-res',
      active_url: urls[0],
      urls,
      expected_bytes: expectedBytes,
      expected_sha256: 'a'.repeat(64)
    }
    return { task, spec }
  }

  it('AC-2.1: 多源分块单源校验失败（含 failedUrl）时，原 candidateUrls 不变异，单流首跳 url2 且 url1 单流调用次数 = 0', async () => {
    const url1 = 'https://download.iocn.cn/firefly-resources/payload.bin?v=aaaaaaaa'
    const url2 =
      'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources/payload.bin'
    const inputUrls = [url1, url2]
    const { task, spec } = createTaskAndSpec(inputUrls)

    const downloadWithFixedBlocks = vi.fn().mockResolvedValue({
      success: false,
      actualSha256: 'b'.repeat(64),
      finalBytes: 0,
      isResumed: false,
      errorCode: 'CHECKSUM_MISMATCH',
      errorMessage: 'CHECKSUM_MISMATCH: bad cdn mirror',
      failedUrl: url1
    } satisfies VerifiedDownloadResult)

    const singleStreamCalledUrls: string[] = []
    let archiveFilePath = ''
    const downloadWithVerification = vi.fn().mockImplementation(async (opts: { url: string }) => {
      singleStreamCalledUrls.push(opts.url)
      fs.writeFileSync(archiveFilePath, Buffer.from('verified-payload'))
      return {
        success: true,
        actualSha256: 'a'.repeat(64),
        finalBytes: 16,
        isResumed: false
      } satisfies VerifiedDownloadResult
    })

    const { host, archivePath, markVerifiedSync } = createMockHost({
      downloadWithFixedBlocks,
      downloadWithVerification
    })
    archiveFilePath = archivePath

    await mrInstallerDownloadAndInstallSingleResource(host, 'mod-test', task, spec)

    // 断言原入参数组未被原地变异
    expect(inputUrls).toEqual([url1, url2])
    expect(spec.urls).toEqual([url1, url2])
    // 断言单流首跳直接切到 url2，且完全跳过坏源 url1
    expect(singleStreamCalledUrls).toEqual([url2])
    expect(singleStreamCalledUrls.filter(u => u === url1)).toHaveLength(0)
    expect(markVerifiedSync).toHaveBeenCalledWith('custom-test-resource', true, 'a'.repeat(64))
  })

  it('AC-2.2: 分块续传失败（isResumed===true 且无 failedUrl）不误杀 url1，单流按原序从 url1 重下成功', async () => {
    const url1 = 'https://download.iocn.cn/firefly-resources/payload.bin?v=aaaaaaaa'
    const url2 =
      'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources/payload.bin'
    const { task, spec } = createTaskAndSpec([url1, url2])

    const downloadWithFixedBlocks = vi.fn().mockResolvedValue({
      success: false,
      actualSha256: 'c'.repeat(64),
      finalBytes: 0,
      isResumed: true,
      errorCode: 'CHECKSUM_MISMATCH',
      errorMessage: 'CHECKSUM_MISMATCH: resumed part corrupt'
    } satisfies VerifiedDownloadResult)

    const singleStreamCalledUrls: string[] = []
    let archiveFilePath = ''
    const downloadWithVerification = vi.fn().mockImplementation(async (opts: { url: string }) => {
      singleStreamCalledUrls.push(opts.url)
      fs.writeFileSync(archiveFilePath, Buffer.from('clean-payload'))
      return {
        success: true,
        actualSha256: 'a'.repeat(64),
        finalBytes: 13,
        isResumed: false
      } satisfies VerifiedDownloadResult
    })

    const { host, archivePath } = createMockHost({
      downloadWithFixedBlocks,
      downloadWithVerification
    })
    archiveFilePath = archivePath

    await mrInstallerDownloadAndInstallSingleResource(host, 'mod-test', task, spec)

    expect(singleStreamCalledUrls).toEqual([url1])
  })

  it('AC-2.3: 多源混下无 failedUrl 且后续单流全网络超时，仍确定性返回原 lastChecksumError', async () => {
    const url1 = 'https://download.iocn.cn/firefly-resources/payload.bin?v=aaaaaaaa'
    const url2 =
      'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources/payload.bin'
    const { task, spec } = createTaskAndSpec([url1, url2])

    const downloadWithFixedBlocks = vi.fn().mockResolvedValue({
      success: false,
      actualSha256: 'd'.repeat(64),
      finalBytes: 0,
      isResumed: false,
      errorCode: 'CHECKSUM_MISMATCH',
      errorMessage: 'CHECKSUM_MISMATCH: mixed multi-source mismatch'
    } satisfies VerifiedDownloadResult)

    const singleStreamCalledUrls: string[] = []
    const downloadWithVerification = vi.fn().mockImplementation(async (opts: { url: string }) => {
      singleStreamCalledUrls.push(opts.url)
      if (opts.url === url1) {
        throw new Error('ETIMEDOUT')
      }
      return {
        success: false,
        actualSha256: '',
        finalBytes: 0,
        errorCode: 'REQUEST_ERROR',
        errorMessage: 'ECONNRESET'
      } satisfies VerifiedDownloadResult
    })

    const { host, flushProgress, markVerifiedSync } = createMockHost({
      downloadWithFixedBlocks,
      downloadWithVerification
    })

    await expect(
      mrInstallerDownloadAndInstallSingleResource(host, 'mod-test', task, spec)
    ).rejects.toThrow('CHECKSUM_MISMATCH: mixed multi-source mismatch')

    expect(singleStreamCalledUrls).toEqual([url1, url2])
    expect(flushProgress).toHaveBeenCalledWith(
      'custom-test-resource',
      'failed',
      0,
      'CHECKSUM_MISMATCH: mixed multi-source mismatch'
    )
    expect(markVerifiedSync).toHaveBeenCalledWith(
      'custom-test-resource',
      false,
      'd'.repeat(64),
      'CHECKSUM_MISMATCH: mixed multi-source mismatch'
    )
  })

  it('AC-2.4: 双源全校验失败直接终止，绝不回头重下已证伪坏源', async () => {
    const url1 = 'https://download.iocn.cn/firefly-resources/payload.bin?v=aaaaaaaa'
    const url2 =
      'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources/payload.bin'
    const { task, spec } = createTaskAndSpec([url1, url2])

    const downloadWithFixedBlocks = vi.fn().mockResolvedValue({
      success: false,
      actualSha256: 'b'.repeat(64),
      finalBytes: 0,
      isResumed: false,
      errorCode: 'CHECKSUM_MISMATCH',
      errorMessage: 'CHECKSUM_MISMATCH: url1 bad',
      failedUrl: url1
    } satisfies VerifiedDownloadResult)

    const singleStreamCalledUrls: string[] = []
    const downloadWithVerification = vi.fn().mockImplementation(async (opts: { url: string }) => {
      singleStreamCalledUrls.push(opts.url)
      return {
        success: false,
        actualSha256: 'e'.repeat(64),
        finalBytes: 8 * 1024 * 1024,
        isResumed: false,
        errorCode: 'SHA256_HASH_MISMATCH',
        errorMessage: 'SHA256_HASH_MISMATCH: url2 bad'
      } satisfies VerifiedDownloadResult
    })

    const { host, markVerifiedSync } = createMockHost({
      downloadWithFixedBlocks,
      downloadWithVerification
    })

    await expect(
      mrInstallerDownloadAndInstallSingleResource(host, 'mod-test', task, spec)
    ).rejects.toThrow('SHA256_HASH_MISMATCH: url2 bad')

    // url1 已被分块精准归因，单流只尝试 url2 一次即终止
    expect(singleStreamCalledUrls).toEqual([url2])
    expect(markVerifiedSync).toHaveBeenCalledWith(
      'custom-test-resource',
      false,
      'e'.repeat(64),
      'SHA256_HASH_MISMATCH: url2 bad'
    )
  })

  it('AC-2.5: 单流阶段源 1 校验失败 + 源 2 网络超时（混合失败），确定性返回校验失败错误', async () => {
    const url1 = 'https://download.iocn.cn/firefly-resources/small.bin'
    const url2 =
      'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources/small.bin'
    // 小于 4MiB 跳过并发分块，直接走多源单流
    const { task, spec } = createTaskAndSpec([url1, url2], 1024 * 1024)

    const singleStreamCalledUrls: string[] = []
    const downloadWithVerification = vi.fn().mockImplementation(async (opts: { url: string }) => {
      singleStreamCalledUrls.push(opts.url)
      if (opts.url === url1) {
        return {
          success: false,
          actualSha256: 'f'.repeat(64),
          finalBytes: 1024 * 1024,
          isResumed: false,
          errorCode: 'SHA256_HASH_MISMATCH',
          errorMessage: 'SHA256_HASH_MISMATCH: url1 corrupt'
        } satisfies VerifiedDownloadResult
      }
      throw new Error('ETIMEDOUT')
    })

    const { host } = createMockHost({
      downloadWithVerification
    })

    await expect(
      mrInstallerDownloadAndInstallSingleResource(host, 'mod-test', task, spec)
    ).rejects.toThrow('SHA256_HASH_MISMATCH: url1 corrupt')

    expect(singleStreamCalledUrls).toEqual([url1, url2])
  })

  it('AC-2.6: 单源场景分块校验失败（即使带 failedUrl），保留且仅保留 1 次单流重试兜底并记录 logger.warn', async () => {
    const url1 = 'https://only-source.example.com/payload.bin'
    const { task, spec } = createTaskAndSpec([url1])

    const warnSpy = vi.spyOn(logger, 'warn')

    const downloadWithFixedBlocks = vi.fn().mockResolvedValue({
      success: false,
      actualSha256: 'b'.repeat(64),
      finalBytes: 0,
      isResumed: false,
      errorCode: 'CHECKSUM_MISMATCH',
      errorMessage: 'CHECKSUM_MISMATCH: transient corrupt',
      failedUrl: url1
    } satisfies VerifiedDownloadResult)

    const singleStreamCalledUrls: string[] = []
    let archiveFilePath = ''
    const downloadWithVerification = vi.fn().mockImplementation(async (opts: { url: string }) => {
      singleStreamCalledUrls.push(opts.url)
      fs.writeFileSync(archiveFilePath, Buffer.from('recovered-payload'))
      return {
        success: true,
        actualSha256: 'a'.repeat(64),
        finalBytes: 17,
        isResumed: false
      } satisfies VerifiedDownloadResult
    })

    const { host, archivePath } = createMockHost({
      downloadWithFixedBlocks,
      downloadWithVerification
    })
    archiveFilePath = archivePath

    await mrInstallerDownloadAndInstallSingleResource(host, 'mod-test', task, spec)

    expect(singleStreamCalledUrls).toEqual([url1])
    expect(warnSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('单源并发分块校验失败，保留 1 次单流重试兜底')
    )
  })
})
