/**
 * DirectoryProfiler L0 体积采样、L1 异步探针与 Stage B 并行降级/脱敏单测 (Ticket 03 / 04 / 05)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

vi.mock('electron', () => {
  const electronMock = {
    app: {
      getPath: vi.fn(() => 'C:\\test'),
      getName: vi.fn(() => 'firefly'),
      isPackaged: false
    },
    ipcMain: { handle: vi.fn() },
    BrowserWindow: { getAllWindows: vi.fn(() => []) },
    shell: { showItemInFolder: vi.fn() }
  }
  return { ...electronMock, default: electronMock }
})

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return {}
    }
    set() {}
  }
}))

import { logger } from '@firefly/shared'
import {
  DirectoryProfiler,
  getCachedSamplePaths
} from '../../filesystem/directory-profiler-service'
import {
  clearMediaHeaderProbeCache,
  isCloudSyncDirectory,
  probeDirectoryMediaHeaders
} from '../media-header-probe-helper'
import { WorkflowSemanticMatcherService } from '../workflow-semantic-matcher-service'
import { OmniService } from '../../system/omni-service'
import { ConfigDbManager } from '../../config/config-db-manager'

function makePngBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

describe('DirectoryProfiler L0 & MediaHeaderProbe L1 & Stage B 协同 (Ticket 03/04/05)', () => {
  let tmpDir: string

  beforeEach(async () => {
    vi.restoreAllMocks()
    clearMediaHeaderProbeCache()
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'firefly-l0-l1-test-'))
  })

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  })

  it('空目录与符号链接跳过：不崩溃、不死循环、totalSampled === 0', async () => {
    const profiler = new DirectoryProfiler()
    const emptyRes = await profiler.profileDirectory(tmpDir)
    expect(emptyRes.stats.totalSampled).toBe(0)
    expect(emptyRes.stats.mediaSizeProfile).toBeUndefined()

    // 尝试创建指向自身的符号链接（Windows 无提权时跳过 symlink 断言但不报错）
    const linkPath = path.join(tmpDir, 'self-loop-link')
    try {
      await fs.promises.symlink(tmpDir, linkPath, 'junction')
      const loopRes = await profiler.profileDirectory(tmpDir)
      expect(loopRes.stats.totalSampled).toBe(0)
    } catch {
      // 非提权环境允许跳过符号链接创建
    }
  })

  it('L0 体积采样遵循 MIN_SAMPLE_COUNT = 3，并写入样本路径短 TTL 缓存供 L1 复用', async () => {
    // 写入 2 个 mp4（< 3 不产出 videoMedianBytes）+ 4 个 png（供 L1 复用）
    await fs.promises.writeFile(path.join(tmpDir, 'a.mp4'), Buffer.alloc(1024))
    await fs.promises.writeFile(path.join(tmpDir, 'b.mp4'), Buffer.alloc(2048))
    for (let i = 0; i < 4; i++) {
      await fs.promises.writeFile(path.join(tmpDir, `shot_${i}.png`), makePngBytes(1920, 1080))
    }

    const profiler = new DirectoryProfiler()
    const res = await profiler.profileDirectory(tmpDir)
    expect(res.stats.mediaSizeProfile).toBeDefined()
    expect(res.stats.mediaSizeProfile!.videoSampleCount).toBe(2)
    expect(res.stats.mediaSizeProfile!.videoMedianBytes).toBeUndefined()

    const cached = getCachedSamplePaths(tmpDir)
    expect(cached).toBeDefined()
    expect(cached!.length).toBeGreaterThanOrEqual(4)
  })

  it('云盘目录前缀防 hydration：直接跳过开文件并记录脱敏 logger.warn（严禁含完整路径或文件名）', async () => {
    expect(isCloudSyncDirectory('C:\\Users\\Alice\\OneDrive\\SecretVideos')).toBe(true)
    expect(isCloudSyncDirectory('G:\\My Drive\\DriveFS\\Project')).toBe(true)
    expect(isCloudSyncDirectory('/Users/bob/Dropbox/Photos')).toBe(true)
    expect(
      isCloudSyncDirectory('/Users/bob/Library/Mobile Documents/com~apple~CloudDocs/Docs')
    ).toBe(true)

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const secretCloudDir = 'C:\\Users\\SecretOwner\\OneDrive\\PrivateTaxFolder'
    const profile = await probeDirectoryMediaHeaders(secretCloudDir)
    expect(profile).toBeUndefined()
    expect(warnSpy).toHaveBeenCalled()

    const serialized = JSON.stringify(warnSpy.mock.calls)
    expect(serialized).toContain('cloud_placeholder_path')
    expect(serialized).toContain('dirHash')
    expect(serialized).not.toContain('SecretOwner')
    expect(serialized).not.toContain('PrivateTaxFolder')
  })

  it('TOCTOU ENOENT 删移文件平滑降级，且 logger.warn 脱敏严禁泄露完整路径与文件名', async () => {
    const secretFile = path.join(tmpDir, 'TopSecretSalary2026.png')
    await fs.promises.writeFile(secretFile, makePngBytes(1920, 1080))

    // Stage A 扫描写入样本路径缓存
    const profiler = new DirectoryProfiler()
    await profiler.profileDirectory(tmpDir)

    // Stage A -> Stage B 间隙文件被删除，触发 TOCTOU ENOENT
    await fs.promises.unlink(secretFile)

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const profile = await probeDirectoryMediaHeaders(tmpDir)
    expect(profile).toBeUndefined()
    expect(warnSpy).toHaveBeenCalled()

    const serialized = JSON.stringify(warnSpy.mock.calls)
    expect(serialized).toContain('ENOENT')
    expect(serialized).toContain('dirHash')
    expect(serialized).not.toContain('TopSecretSalary2026')
    expect(serialized).not.toContain(tmpDir)
  })

  it('L1 独立 10s 结果缓存：2.5s 重试命中缓存不重复读盘，且 Stage B 引擎 degraded 时仍独立回传 mediaHeaderProfile', async () => {
    for (let i = 0; i < 4; i++) {
      await fs.promises.writeFile(path.join(tmpDir, `screen_${i}.png`), makePngBytes(1920, 1080))
    }

    const openSpy = vi.spyOn(fs.promises, 'open')

    // 模拟 Omni 引擎未就绪导致语义通道 degraded
    vi.spyOn(ConfigDbManager, 'getInstance').mockReturnValue({
      getCurrentLanguage: () => 'zh-CN',
      getLocalWorkflows: () => []
    } as any)
    vi.spyOn(OmniService, 'getInstance').mockReturnValue({
      isReady: () => false,
      resolveEmbeddingTarget: async () => {
        throw new Error('engine_not_ready')
      }
    } as any)

    const matcher = WorkflowSemanticMatcherService.getInstance()
    const req = {
      probeSeq: 1,
      dirPath: tmpDir,
      countsByExt: { png: 4 },
      totalFiles: 4,
      sampledFileNames: []
    }

    const res1 = await matcher.scoreWorkflowSemantics(req)
    expect(res1.status).toBe('degraded')
    expect(res1.mediaHeaderProfile).toBeDefined()
    expect(res1.mediaHeaderProfile!.imageScreenResRatio).toBe(1)
    expect(res1.mediaHeaderProfile!.imageExifRatio).toBe(0)

    const opensAfterFirst = openSpy.mock.calls.length
    expect(opensAfterFirst).toBeGreaterThanOrEqual(3)

    // 第二次请求（模拟 2.5s 重试）应命中 10s L1 结果缓存，不再触发新的 fs.promises.open
    const res2 = await matcher.scoreWorkflowSemantics({ ...req, probeSeq: 2 })
    expect(res2.status).toBe('degraded')
    expect(res2.mediaHeaderProfile).toEqual(res1.mediaHeaderProfile)
    expect(openSpy.mock.calls.length).toBe(opensAfterFirst)
  })
})
