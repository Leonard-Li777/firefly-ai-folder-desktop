// @vitest-environment node

import { promises as fsp, readFileSync } from 'node:fs'
import type { Dirent, Stats } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'C:\\test-user-data'),
    getName: vi.fn(() => 'firefly'),
    isPackaged: false
  },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) }
}))

import { logger } from '@firefly/shared'
import { LinkManager } from '@/electron/runtime-services/filesystem/virtual-directory-service/LinkManager'
import { UserTierDataManager } from '@firefly/core-engine'

const here = path.dirname(fileURLToPath(import.meta.url))
const asyncFsSource = readFileSync(
  path.resolve(here, '..', '..', '..', '..', 'infra', 'fs', 'async-fs.ts'),
  'utf-8'
)
const userTierManagerSource = readFileSync(
  path.resolve(
    here,
    '..',
    '..',
    '..',
    '..',
    '..',
    '..',
    'pro',
    'packages',
    'core-engine',
    'src',
    'services',
    'user-tier-data-manager.ts'
  ),
  'utf-8'
)

function makeErrno(code: string, message?: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message ?? `${code}: simulated fs error`)
  err.code = code
  return err
}

function makeDirent(name: string, kind: 'file' | 'dir' | 'symlink'): Dirent {
  return {
    name,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    path: '',
    parentPath: ''
  } as unknown as Dirent
}

function makeStats(opts: { isFile?: boolean; isSymbolicLink?: boolean; nlink?: number }): Stats {
  return {
    isFile: () => opts.isFile ?? true,
    isDirectory: () => false,
    isSymbolicLink: () => opts.isSymbolicLink ?? false,
    nlink: opts.nlink ?? 1
  } as unknown as Stats
}

function createMockDb(analyzedNames: string[] = []) {
  return {
    prepare: vi.fn((sql: string) => {
      if (sql.includes('FROM workspaces')) {
        return { get: vi.fn(() => ({ workspace_id: 'ws-1' })) }
      }
      if (sql.includes('FROM workspace_files')) {
        return {
          all: vi.fn(() => analyzedNames.map(name => ({ name, path: `D:\\ws\\${name}` })))
        }
      }
      return { get: vi.fn(), all: vi.fn(() => []), run: vi.fn() }
    })
  } as any
}

function createLinkManager(analyzedNames: string[] = []): LinkManager {
  return new LinkManager(
    createMockDb(analyzedNames),
    vi.fn(async () => []),
    vi.fn(async () => {})
  )
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Ticket 06 · P2-3 LinkManager 清理串行化、只读零损伤与分级日志 (AC-8)', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(logger, 'info').mockImplementation(() => {})
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    vi.spyOn(logger, 'error').mockImplementation(() => {})
    vi.spyOn(logger, 'debug').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })

  describe('1. 同根目录串行化、错误隔离与 Map 零泄漏', () => {
    it('同一根目录并发触发多次清理（含 Win32 大小写/尾斜杠差异路径）严格串行执行且零泄漏', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const manager = createLinkManager()
      const events: string[] = []
      const gate1 = createDeferred()
      const gate2 = createDeferred()

      let runCount = 0
      vi.spyOn(manager as any, 'runCleanupVirtualDirectory').mockImplementation(async () => {
        const id = ++runCount
        events.push(`start-${id}`)
        if (id === 1) await gate1.promise
        if (id === 2) await gate2.promise
        events.push(`end-${id}`)
      })

      const p1 = manager.cleanupVirtualDirectory('D:\\MyWorkspace\\')
      const p2 = manager.cleanupVirtualDirectory('d:\\myworkspace')
      const p3 = manager.cleanupVirtualDirectory('D:\\MYWORKSPACE\\\\')

      // 等待微任务让第一个任务启动
      await Promise.resolve()
      await Promise.resolve()
      expect(events).toEqual(['start-1'])
      expect((manager as any).cleanupInFlightByRoot.size).toBe(1)

      gate1.resolve()
      await p1
      await Promise.resolve()
      await Promise.resolve()
      expect(events).toEqual(['start-1', 'end-1', 'start-2'])
      expect((manager as any).cleanupInFlightByRoot.size).toBe(1)

      gate2.resolve()
      await Promise.all([p2, p3])
      expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3'])
      // 全部完成后 Map 必须为空，零泄漏
      expect((manager as any).cleanupInFlightByRoot.size).toBe(0)
    })

    it('前一次清理抛出异常时不毒化后续队列，且完成后 Map 正确清理无泄漏', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const manager = createLinkManager()
      const events: string[] = []
      const gate1 = createDeferred()

      let call = 0
      vi.spyOn(manager as any, 'runCleanupVirtualDirectory').mockImplementation(async () => {
        const id = ++call
        events.push(`start-${id}`)
        if (id === 1) {
          await gate1.promise
          events.push('throw-1')
          throw new Error('boom-first-run')
        }
        events.push(`end-${id}`)
      })

      const p1 = manager.cleanupVirtualDirectory('D:\\WsErr')
      const p2 = manager.cleanupVirtualDirectory('d:\\wserr\\')

      gate1.resolve()
      await expect(p1).rejects.toThrow('boom-first-run')
      await expect(p2).resolves.toBeUndefined()

      expect(events).toEqual(['start-1', 'throw-1', 'start-2', 'end-2'])
      expect((manager as any).cleanupInFlightByRoot.size).toBe(0)
    })

    it('不同根目录互不阻塞，可独立并发执行', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const manager = createLinkManager()
      const events: string[] = []
      const gateA = createDeferred()
      const gateB = createDeferred()

      vi.spyOn(manager as any, 'runCleanupVirtualDirectory').mockImplementation(
        async (wsPath: string) => {
          events.push(`start-${wsPath}`)
          if (wsPath === 'D:\\RootA') await gateA.promise
          else await gateB.promise
          events.push(`end-${wsPath}`)
        }
      )

      const pA = manager.cleanupVirtualDirectory('D:\\RootA')
      const pB = manager.cleanupVirtualDirectory('D:\\RootB')

      await Promise.resolve()
      await Promise.resolve()
      expect(events).toContain('start-D:\\RootA')
      expect(events).toContain('start-D:\\RootB')
      expect((manager as any).cleanupInFlightByRoot.size).toBe(2)

      gateB.resolve()
      await pB
      expect((manager as any).cleanupInFlightByRoot.size).toBe(1)

      gateA.resolve()
      await pA
      expect((manager as any).cleanupInFlightByRoot.size).toBe(0)
    })
  })

  describe('2. unlinkWithReadonlyFallback 严格 .lnk 守卫与用户原始文件零损伤', () => {
    it('Win32 独立只读 .lnk（!isSymbolicLink && isFile && nlink === 1）遇 EPERM 时 chmod(0o666) 并重试删除成功', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const manager = createLinkManager()
      const rootDir = 'D:\\ws\\.VirtualDirectory'

      vi.spyOn(fsp, 'stat').mockResolvedValue(makeStats({ isFile: false }))
      vi.spyOn(fsp, 'readdir').mockResolvedValue([makeDirent('orphan.lnk', 'file')] as any)
      const unlinkSpy = vi
        .spyOn(fsp, 'unlink')
        .mockRejectedValueOnce(makeErrno('EPERM'))
        .mockResolvedValueOnce(undefined)
      const lstatSpy = vi
        .spyOn(fsp, 'lstat')
        .mockResolvedValue(makeStats({ isFile: true, isSymbolicLink: false, nlink: 1 }))
      const chmodSpy = vi.spyOn(fsp, 'chmod').mockResolvedValue(undefined)

      await manager.cleanupVirtualDirectory('D:\\ws')

      const target = path.join(rootDir, 'orphan.lnk')
      expect(lstatSpy).toHaveBeenCalledWith(target)
      expect(chmodSpy).toHaveBeenCalledTimes(1)
      expect(chmodSpy).toHaveBeenCalledWith(target, 0o666)
      expect(unlinkSpy).toHaveBeenCalledTimes(2)
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.info).not.toHaveBeenCalled()
    })

    it('硬链接（nlink > 1）、符号链接与非 .lnk 普通只读文件遇 EPERM/EACCES 时严禁 chmod，输出聚合单条 info(skippedProtected=3)', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const manager = createLinkManager()

      vi.spyOn(fsp, 'stat').mockResolvedValue(makeStats({ isFile: false }))
      vi.spyOn(fsp, 'readdir').mockResolvedValue([
        makeDirent('hardlink.lnk', 'file'),
        makeDirent('symlink.lnk', 'symlink'),
        makeDirent('readonly-doc.pdf', 'file')
      ] as any)

      vi.spyOn(fsp, 'unlink').mockImplementation(async (p: any) => {
        const s = String(p)
        if (s.endsWith('readonly-doc.pdf')) throw makeErrno('EACCES')
        throw makeErrno('EPERM')
      })

      vi.spyOn(fsp, 'lstat').mockImplementation(async (p: any) => {
        const s = String(p)
        if (s.endsWith('hardlink.lnk')) {
          return makeStats({ isFile: true, isSymbolicLink: false, nlink: 2 })
        }
        if (s.endsWith('symlink.lnk')) {
          return makeStats({ isFile: false, isSymbolicLink: true, nlink: 1 })
        }
        return makeStats({ isFile: true, isSymbolicLink: false, nlink: 1 })
      })

      const chmodSpy = vi.spyOn(fsp, 'chmod').mockResolvedValue(undefined)

      await manager.cleanupVirtualDirectory('D:\\ws')

      // 硬链接、符号链接、非 .lnk 普通文件 chmod 次数必须严格为 0
      expect(chmodSpy).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.debug).toHaveBeenCalledTimes(3)
      // 整轮清理仅输出 1 条聚合 info，包含 skippedProtected=3
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(String((logger.info as any).mock.calls[0][1])).toContain('skippedProtected=3')
    })

    it('非 Win32 平台（如 darwin）即使独立 .lnk 遇 EPERM 也严禁调用 chmod', async () => {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const manager = createLinkManager()

      vi.spyOn(fsp, 'stat').mockResolvedValue(makeStats({ isFile: false }))
      vi.spyOn(fsp, 'readdir').mockResolvedValue([makeDirent('orphan.lnk', 'file')] as any)
      vi.spyOn(fsp, 'unlink').mockRejectedValue(makeErrno('EPERM'))
      vi.spyOn(fsp, 'lstat').mockResolvedValue(
        makeStats({ isFile: true, isSymbolicLink: false, nlink: 1 })
      )
      const chmodSpy = vi.spyOn(fsp, 'chmod').mockResolvedValue(undefined)

      await manager.cleanupVirtualDirectory('/tmp/ws')

      expect(chmodSpy).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(String((logger.info as any).mock.calls[0][1])).toContain('skippedProtected=1')
    })

    it('Win32 独立 .lnk 经 chmod 后重试 unlink 仍 EPERM 时，降级 debug 并计入 skippedProtected=1，无 WARN', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      const manager = createLinkManager()

      vi.spyOn(fsp, 'stat').mockResolvedValue(makeStats({ isFile: false }))
      vi.spyOn(fsp, 'readdir').mockResolvedValue([makeDirent('locked.lnk', 'file')] as any)
      vi.spyOn(fsp, 'unlink').mockRejectedValue(makeErrno('EPERM'))
      vi.spyOn(fsp, 'lstat').mockResolvedValue(
        makeStats({ isFile: true, isSymbolicLink: false, nlink: 1 })
      )
      const chmodSpy = vi.spyOn(fsp, 'chmod').mockResolvedValue(undefined)

      await manager.cleanupVirtualDirectory('D:\\ws')

      expect(chmodSpy).toHaveBeenCalledTimes(1)
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(String((logger.info as any).mock.calls[0][1])).toContain('skippedProtected=1')
    })
  })

  describe('3. 分级日志可观测性与 async-fs.ts 零修改护栏', () => {
    it('unlink ENOENT 完全静默，unlink EBUSY 降级 debug，均不记 WARN 也不触发 chmod', async () => {
      const manager = createLinkManager()

      vi.spyOn(fsp, 'stat').mockResolvedValue(makeStats({ isFile: false }))
      vi.spyOn(fsp, 'readdir').mockResolvedValue([
        makeDirent('gone.txt', 'file'),
        makeDirent('busy.txt', 'file')
      ] as any)
      vi.spyOn(fsp, 'unlink').mockImplementation(async (p: any) => {
        if (String(p).endsWith('gone.txt')) throw makeErrno('ENOENT')
        throw makeErrno('EBUSY')
      })
      const chmodSpy = vi.spyOn(fsp, 'chmod').mockResolvedValue(undefined)

      await manager.cleanupVirtualDirectory('D:\\ws')

      expect(chmodSpy).not.toHaveBeenCalled()
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.info).not.toHaveBeenCalled()
      // 仅 busy.txt 记 1 条 debug；gone.txt (ENOENT) 完全静默
      expect(logger.debug).toHaveBeenCalledTimes(1)
      expect(String((logger.debug as any).mock.calls[0][1])).toContain('EBUSY')
    })

    it('readdir ENOENT 与 rmdir 预期错误码（ENOENT/ENOTEMPTY/EBUSY/EPERM/EACCES）全部降级 debug，零 WARN', async () => {
      const manager = createLinkManager()
      const expectedCodes = ['ENOENT', 'ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES']

      vi.spyOn(fsp, 'stat').mockResolvedValue(makeStats({ isFile: false }))
      vi.spyOn(fsp, 'readdir').mockImplementation(async (dirPath: any) => {
        const s = String(dirPath)
        if (s.endsWith('.VirtualDirectory')) {
          return [
            makeDirent('vanished-dir', 'dir'),
            ...expectedCodes.map(c => makeDirent(`dir-${c}`, 'dir'))
          ] as any
        }
        if (s.endsWith('vanished-dir')) {
          throw makeErrno('ENOENT')
        }
        return [] as any
      })
      vi.spyOn(fsp, 'rmdir').mockImplementation(async (dirPath: any) => {
        const s = String(dirPath)
        for (const code of expectedCodes) {
          if (s.endsWith(`dir-${code}`)) throw makeErrno(code)
        }
      })

      await manager.cleanupVirtualDirectory('D:\\ws')

      expect(logger.warn).not.toHaveBeenCalled()
      // vanished-dir readdir ENOENT + vanished-dir post-readdir ENOENT + 5 个 expected rmdir 错误
      expect((logger.debug as any).mock.calls.length).toBeGreaterThanOrEqual(6)
    })

    it('真实底层 I/O 错误（EIO / EMFILE / ENOSPC）在 unlink / readdir / rmdir 上均保留 WARN', async () => {
      const manager = createLinkManager()

      vi.spyOn(fsp, 'stat').mockResolvedValue(makeStats({ isFile: false }))
      vi.spyOn(fsp, 'readdir').mockImplementation(async (dirPath: any) => {
        const s = String(dirPath)
        if (s.endsWith('.VirtualDirectory')) {
          return [
            makeDirent('eio.txt', 'file'),
            makeDirent('enospc.txt', 'file'),
            makeDirent('emfile-dir', 'dir'),
            makeDirent('eio-rmdir-dir', 'dir')
          ] as any
        }
        if (s.endsWith('emfile-dir')) {
          throw makeErrno('EMFILE')
        }
        return [] as any
      })
      vi.spyOn(fsp, 'unlink').mockImplementation(async (p: any) => {
        if (String(p).endsWith('eio.txt')) throw makeErrno('EIO')
        throw makeErrno('ENOSPC')
      })
      vi.spyOn(fsp, 'rmdir').mockImplementation(async (dirPath: any) => {
        if (String(dirPath).endsWith('eio-rmdir-dir')) throw makeErrno('EIO')
      })

      await manager.cleanupVirtualDirectory('D:\\ws')

      // eio.txt (unlink EIO) + enospc.txt (unlink ENOSPC) + emfile-dir (readdir EMFILE)
      // + emfile-dir (post-readdir EMFILE) + eio-rmdir-dir (rmdir EIO)
      expect((logger.warn as any).mock.calls.length).toBeGreaterThanOrEqual(4)
    })

    it('源码护栏：async-fs.ts 的 safeUnlink 未被改动（不含 chmod）', () => {
      const safeUnlinkIdx = asyncFsSource.indexOf('export async function safeUnlink')
      expect(safeUnlinkIdx).toBeGreaterThan(-1)
      const safeUnlinkSlice = asyncFsSource.slice(safeUnlinkIdx)
      expect(safeUnlinkSlice).not.toContain('chmod')
    })
  })
})

describe('Ticket 06 · P2-3 UserTierDataManager [DEBUG-ENTITLE] 日志降噪与脱敏 (AC-9)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(logger, 'info').mockImplementation(() => {})
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    vi.spyOn(logger, 'error').mockImplementation(() => {})
    vi.spyOn(logger, 'debug').mockImplementation(() => {})
    UserTierDataManager.resetInstance()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    UserTierDataManager.resetInstance()
  })

  function buildTierData(overrides: Record<string, any> = {}) {
    return {
      tier: 'pro',
      firecores: 100,
      ref_code: 'REF123',
      version: 2,
      entitlements: [
        { type: 'private_dir_unlimited', token: 'SECRET-TOKEN-DO-NOT-LOG', source: 'order' }
      ],
      computed_limits: { analysis_quota_total: 999999 },
      counters: { analyzed: 10 },
      subscription: {
        status: 'active',
        auto_renew: true,
        channel_subscriptions: {},
        expires_at: null
      },
      ...overrides
    }
  }

  function createManagerForSyncTest(localData: any, cloudData: any) {
    const manager = UserTierDataManager.getInstance({
      db: () => null,
      encryptionKey: Buffer.alloc(32, 1),
      hmacKey: Buffer.alloc(32, 2),
      machineId: 'machine-secret-id-9999',
      tierConstants: {
        welcomeGrantFirecores: 95,
        tierLimits: {
          free: { analysis_quota_total: 200 },
          pro: { analysis_quota_total: 999999 }
        }
      },
      configGet: () => undefined,
      configSet: vi.fn().mockResolvedValue(undefined),
      getTierService: () =>
        ({
          syncFromCloud: vi.fn().mockResolvedValue(cloudData),
          getFirecoreTransactions: vi.fn().mockResolvedValue([])
        }) as any,
      isOnline: () => true,
      checkIntervalMs: -1,
      onDataChanged: vi.fn()
    } as any)

    ;(manager as any).data = localData
    vi.spyOn(manager as any, 'encryptAndPersistLocal').mockResolvedValue(undefined)
    vi.clearAllMocks()
    return manager
  }

  it('源码护栏：生产 INFO 日志不再包含 [DEBUG-ENTITLE] 或 %s 占位符', () => {
    expect(userTierManagerSource).not.toMatch(/logger\.info[\s\S]{0,120}\[DEBUG-ENTITLE\]/)
    expect(userTierManagerSource).not.toContain('[DEBUG-ENTITLE] trySync: local=%s')
  })

  it('isIdentical === true 时不打印任何 [DEBUG-ENTITLE] 日志（info 与 debug 均为 0）', async () => {
    const same = buildTierData()
    const manager = createManagerForSyncTest(structuredClone(same), structuredClone(same))

    await manager.trySync()

    const infoMsgs = (logger.info as any).mock.calls.map((c: any[]) => String(c[1]))
    const debugMsgs = (logger.debug as any).mock.calls.map((c: any[]) => String(c[1]))

    expect(infoMsgs.some((m: string) => m.includes('[DEBUG-ENTITLE]'))).toBe(false)
    expect(debugMsgs.some((m: string) => m.includes('[DEBUG-ENTITLE]'))).toBe(false)
  })

  it('发生权益变更（isIdentical === false）时仅以 logger.debug 输出脱敏类型摘要且无 %s/凭证泄漏', async () => {
    const local = buildTierData({
      entitlements: [{ type: 'welcome_bonus', token: 'LOCAL-SECRET-TOKEN' }]
    })
    const cloud = buildTierData({
      version: 3,
      entitlements: [
        { type: 'private_dir_unlimited', token: 'CLOUD-SECRET-TOKEN' },
        { type: 'pro_annual', token: 'ANOTHER-SECRET-TOKEN' }
      ]
    })
    const manager = createManagerForSyncTest(local, cloud)

    await manager.trySync()

    expect(logger.error).not.toHaveBeenCalled()
    const infoMsgs = (logger.info as any).mock.calls.map((c: any[]) => String(c[1]))
    expect(infoMsgs.some((m: string) => m.includes('trySync 开始'))).toBe(true)
    const debugEntitleCalls = (logger.debug as any).mock.calls.filter((c: any[]) =>
      String(c[1]).includes('[DEBUG-ENTITLE]')
    )

    expect(infoMsgs.some((m: string) => m.includes('[DEBUG-ENTITLE]'))).toBe(false)
    expect(debugEntitleCalls).toHaveLength(1)

    const msg = String(debugEntitleCalls[0][1])
    expect(msg).toContain('localEntitlementTypes=["welcome_bonus"]')
    expect(msg).toContain('cloudEntitlementTypes=["private_dir_unlimited","pro_annual"]')
    expect(msg).toContain('isIdentical=false')
    expect(msg).not.toContain('%s')
    expect(msg).not.toContain('LOCAL-SECRET-TOKEN')
    expect(msg).not.toContain('CLOUD-SECRET-TOKEN')
    expect(msg).not.toContain('ANOTHER-SECRET-TOKEN')
    expect(msg).not.toContain('machine-secret-id-9999')
  })
})
