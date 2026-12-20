import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '@firefly/shared'

let mockUserDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => (name === 'userData' ? mockUserDataDir : '')),
    once: vi.fn()
  }
}))

import {
  ProcessReaper,
  EXIT_TASKKILL_TIMEOUT_MS,
  isPidAlive,
  setReaperHooksForTest,
  setTaskkillSpawnForTest
} from '../process-reaper'

describe('Ticket 02: ProcessReaper 启动期异步化、ESRCH/EPERM 预过滤与 exit 同步超时保护', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-async-test-'))
    mockUserDataDir = tmpDir
  })

  afterEach(() => {
    setReaperHooksForTest(null)
    setTaskkillSpawnForTest(null)
    fs.rmSync(tmpDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('isPidAlive: ESRCH 判已退出（false），EPERM 判存活（true）', () => {
    setReaperHooksForTest({
      processKillProbe: (pid: number) => {
        if (pid === 1001) {
          const err = new Error('No such process') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        }
        if (pid === 1002) {
          const err = new Error('Operation not permitted') as NodeJS.ErrnoException
          err.code = 'EPERM'
          throw err
        }
        return true
      }
    })

    expect(isPidAlive(1001)).toBe(false)
    expect(isPidAlive(1002)).toBe(true)
    expect(isPidAlive(1003)).toBe(true)
  })

  it('cleanupStaleProcessesAsync: 0 次 spawnSync；ESRCH 短路不查询；EPERM 与存活 PID 合并单次批量 execFile', async () => {
    const lockPath = path.join(tmpDir, 'runtime-pids.json')
    fs.writeFileSync(
      lockPath,
      JSON.stringify([
        {
          pid: 2001,
          name: 'dead-worker',
          exeName: 'dead-worker.exe',
          createdAt: Date.now() - 5000
        },
        {
          pid: 2002,
          name: 'eperm-worker',
          exeName: 'eperm-worker.exe',
          createdAt: Date.now() - 5000
        },
        {
          pid: 2003,
          name: 'alive-worker',
          exeName: 'alive-worker.exe',
          createdAt: Date.now() - 5000
        }
      ]),
      'utf-8'
    )

    const spawnSyncSpy = vi.fn(() => {
      throw new Error('cleanupStaleProcessesAsync must NEVER call spawnSync')
    })
    const execFileSpy = vi.fn((file: string, args: readonly string[], _opts: any, cb: any) => {
      const stdout =
        process.platform === 'win32'
          ? JSON.stringify([
              { ProcessId: 2002, Name: 'eperm-worker.exe', ExecutablePath: '', CreationDate: 0 },
              { ProcessId: 2003, Name: 'alive-worker.exe', ExecutablePath: '', CreationDate: 0 }
            ])
          : '2002 Sat Oct 24 09:00:00 2020 /usr/bin/eperm-worker\n2003 Sat Oct 24 09:00:00 2020 /usr/bin/alive-worker'
      cb(null, stdout, '')
      return {} as any
    })
    const taskkillSpawnSpy = vi.fn(() => {
      const child = new EventEmitter() as any
      child.kill = vi.fn()
      setImmediate(() => child.emit('close', 0))
      return child
    })

    setReaperHooksForTest({
      spawnSync: spawnSyncSpy as any,
      execFile: execFileSpy as any,
      processKillProbe: (pid: number) => {
        if (pid === 2001) {
          const err = new Error('ESRCH') as NodeJS.ErrnoException
          err.code = 'ESRCH'
          throw err
        }
        if (pid === 2002) {
          const err = new Error('EPERM') as NodeJS.ErrnoException
          err.code = 'EPERM'
          throw err
        }
        return true
      }
    })
    setTaskkillSpawnForTest(taskkillSpawnSpy as any)

    const reaper = new (ProcessReaper as any)()
    await reaper.cleanupStaleProcessesAsync()

    expect(spawnSyncSpy).not.toHaveBeenCalled()
    expect(execFileSpy).toHaveBeenCalledTimes(1)
    const cmdStr = JSON.stringify(execFileSpy.mock.calls[0][1])
    expect(cmdStr).not.toContain('2001')
    expect(cmdStr).toContain('2002')
    expect(cmdStr).toContain('2003')
  })

  it('cleanupStaleProcessesAsync: 全部 PID 已退出（ESRCH）时 0 次 execFile 与 0 次 spawnSync', async () => {
    const lockPath = path.join(tmpDir, 'runtime-pids.json')
    fs.writeFileSync(
      lockPath,
      JSON.stringify([{ pid: 3001, name: 'gone', exeName: 'gone.exe', createdAt: 1000 }]),
      'utf-8'
    )

    const spawnSyncSpy = vi.fn()
    const execFileSpy = vi.fn()
    setReaperHooksForTest({
      spawnSync: spawnSyncSpy as any,
      execFile: execFileSpy as any,
      processKillProbe: () => {
        const err = new Error('ESRCH') as NodeJS.ErrnoException
        err.code = 'ESRCH'
        throw err
      }
    })

    const reaper = new (ProcessReaper as any)()
    await reaper.cleanupStaleProcessesAsync()

    expect(spawnSyncSpy).not.toHaveBeenCalled()
    expect(execFileSpy).not.toHaveBeenCalled()
  })

  it('exit 同步兜底 cleanup(): Windows taskkill 携带 timeout: 3000 且超时不抛异常', () => {
    const spawnSyncSpy = vi.fn((cmd: string, _args: readonly string[], opts: any) => {
      if (cmd === 'powershell') {
        return {
          status: 0,
          stdout: JSON.stringify([
            { Id: 4001, ProcessName: 'firefly-omni', Path: 'C:\\firefly-omni.exe' }
          ]),
          error: undefined
        }
      }
      const err = new Error('ETIMEDOUT') as NodeJS.ErrnoException
      err.code = 'ETIMEDOUT'
      return { status: null, stdout: '', error: err }
    })

    setReaperHooksForTest({
      spawnSync: spawnSyncSpy as any
    })

    const warnSpy = vi.spyOn(logger, 'warn')
    const reaper = new (ProcessReaper as any)()
    reaper.registerChild(4001, 'firefly-omni', 'firefly-omni.exe')
    expect(() => reaper.cleanup()).not.toThrow()

    if (process.platform === 'win32') {
      const taskkillCall = spawnSyncSpy.mock.calls.find(c => c[0] === 'taskkill')
      expect(taskkillCall).toBeDefined()
      expect(taskkillCall![2]?.timeout).toBe(EXIT_TASKKILL_TIMEOUT_MS)
      expect(EXIT_TASKKILL_TIMEOUT_MS).toBe(3000)
      expect(warnSpy).toHaveBeenCalled()
    }
    warnSpy.mockRestore()
  })
})
