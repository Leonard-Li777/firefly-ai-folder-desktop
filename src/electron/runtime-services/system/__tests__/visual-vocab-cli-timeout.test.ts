import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const execFileSpy = vi.fn()

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    default: {
      ...actual,
      execFile: (...args: any[]) => execFileSpy(...args)
    },
    execFile: (...args: any[]) => execFileSpy(...args)
  }
})

import { verifyVisualVocabWithOmniCli, verifyStagedVisualVocabDir } from '../visual-vocab-txn'

describe('verifyVisualVocabWithOmniCli 超时与诊断上下文', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-visual-vocab-cli-'))
  const fakeExe = path.join(tempDir, 'firefly-omni')
  fs.writeFileSync(fakeExe, 'stub')

  beforeEach(() => {
    execFileSpy.mockReset()
  })

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('默认使用 60_000ms 超时调用 verify-visual-vocab', async () => {
    execFileSpy.mockImplementation((_file: string, _args: string[], opts: any, cb: any) => {
      expect(opts.timeout).toBe(60_000)
      cb(null, {
        stdout: JSON.stringify({ ok: true, dir: tempDir, status: 'ok', encoderId: 2 }),
        stderr: ''
      })
    })

    const res = await verifyVisualVocabWithOmniCli(tempDir, 2, { executablePath: fakeExe })
    expect(res.ok).toBe(true)
    expect(res.encoderId).toBe(2)
  })

  it('子进程超时被 SIGTERM 强杀时返回 status=timeout、code=VERIFY_CLI_TIMEOUT 与诊断信息', async () => {
    execFileSpy.mockImplementation((_file: string, _args: string[], _opts: any, cb: any) => {
      const err: any = new Error(`Command failed: ${fakeExe} verify-visual-vocab ${tempDir}`)
      err.killed = true
      err.signal = 'SIGTERM'
      err.code = null
      err.stdout = ''
      err.stderr = ''
      cb(err)
    })

    const res = await verifyVisualVocabWithOmniCli(tempDir, 2, {
      executablePath: fakeExe,
      timeoutMs: 1234
    })
    expect(res.ok).toBe(false)
    expect(res.status).toBe('timeout')
    expect(res.code).toBe('VERIFY_CLI_TIMEOUT')
    expect(res.error).toContain('timeoutMs=1234')
    expect(res.error).toContain('killed=true')
    expect(res.error).toContain('signal=SIGTERM')
  })

  it('非超时失败返回 status=corrupt、code=VERIFY_CLI_FAILED 并保留 stderr 诊断', async () => {
    execFileSpy.mockImplementation((_file: string, _args: string[], _opts: any, cb: any) => {
      const err: any = new Error('Command failed with exit code 2')
      err.killed = false
      err.signal = null
      err.code = 2
      err.stdout = ''
      err.stderr = 'invalid vocab header checksum'
      cb(err)
    })

    const res = await verifyVisualVocabWithOmniCli(tempDir, 2, { executablePath: fakeExe })
    expect(res.ok).toBe(false)
    expect(res.status).toBe('corrupt')
    expect(res.code).toBe('VERIFY_CLI_FAILED')
    expect(res.error).toContain('exitCode=2')
    expect(res.error).toContain('stderr=invalid vocab header checksum')
  })

  it('ERR_CHILD_PROCESS_STDIO_MAXBUFFER 即使 killed=true 也优先判定为 corrupt 而非 timeout', async () => {
    execFileSpy.mockImplementation((_file: string, _args: string[], _opts: any, cb: any) => {
      const err: any = new Error('stdout maxBuffer length exceeded')
      err.killed = true
      err.signal = 'SIGTERM'
      err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      err.stdout = ''
      err.stderr = ''
      cb(err)
    })

    const res = await verifyVisualVocabWithOmniCli(tempDir, 2, { executablePath: fakeExe })
    expect(res.ok).toBe(false)
    expect(res.status).toBe('corrupt')
    expect(res.code).toBe('VERIFY_CLI_FAILED')
  })

  it('verifyStagedVisualVocabDir 对 timeout 保留 staging 目录并最多重试 1 次，corrupt 严禁重试', async () => {
    const stagingDir = path.join(tempDir, 'staging-vocab')
    fs.mkdirSync(stagingDir, { recursive: true })
    const matrixFile = path.join(stagingDir, 'vocab_v.f16')
    const metaFile = path.join(stagingDir, 'vocab_v.meta.json')
    fs.writeFileSync(matrixFile, 'matrix-bytes')
    fs.writeFileSync(metaFile, '{}')

    // 场景 1：首次 timeout，第二次成功 -> 通过且共调用 2 次
    let callCount = 0
    execFileSpy.mockImplementation((_file: string, _args: string[], _opts: any, cb: any) => {
      callCount++
      if (callCount === 1) {
        const err: any = new Error('timeout')
        err.killed = true
        err.signal = 'SIGTERM'
        err.code = null
        cb(err)
        return
      }
      cb(null, {
        stdout: JSON.stringify({ ok: true, dir: stagingDir, status: 'ok', encoderId: 2 }),
        stderr: ''
      })
    })
    const okRes = await verifyStagedVisualVocabDir({
      dirPath: stagingDir,
      resourceId: 'visual-test-plugin',
      callerTag: 'test',
      exePath: fakeExe,
      isPackaged: true,
      timeoutRetryDelayMs: 0
    })
    expect(okRes.verifyRes?.ok).toBe(true)
    expect(callCount).toBe(2)
    expect(fs.existsSync(matrixFile)).toBe(true)

    // 场景 2：两次均 timeout -> 抛基础设施 VERIFY_CLI_TIMEOUT 错误（不得误报“已损坏”）、恰好调用 2 次且绝不销毁 staging 目录
    execFileSpy.mockReset()
    execFileSpy.mockImplementation((_file: string, _args: string[], _opts: any, cb: any) => {
      const err: any = new Error('timeout')
      err.killed = true
      err.signal = 'SIGTERM'
      err.code = null
      cb(err)
    })
    let timeoutThrownMsg = ''
    try {
      await verifyStagedVisualVocabDir({
        dirPath: stagingDir,
        resourceId: 'visual-test-plugin',
        callerTag: 'test',
        exePath: fakeExe,
        isPackaged: true,
        timeoutRetryDelayMs: 0
      })
    } catch (e: any) {
      timeoutThrownMsg = String(e?.message || e)
    }
    expect(timeoutThrownMsg).toContain('VERIFY_CLI_TIMEOUT')
    expect(timeoutThrownMsg).not.toContain('已损坏')
    expect(execFileSpy).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(matrixFile)).toBe(true)

    // 场景 3：corrupt 严禁重试（仅调用 1 次）
    execFileSpy.mockReset()
    execFileSpy.mockImplementation((_file: string, _args: string[], _opts: any, cb: any) => {
      const err: any = new Error('bad header')
      err.killed = false
      err.signal = null
      err.code = 2
      cb(err)
    })
    await expect(
      verifyStagedVisualVocabDir({
        dirPath: stagingDir,
        resourceId: 'visual-test-plugin',
        callerTag: 'test',
        exePath: fakeExe,
        isPackaged: true,
        timeoutRetryDelayMs: 0
      })
    ).rejects.toThrow()
    expect(execFileSpy).toHaveBeenCalledTimes(1)
  })
})
