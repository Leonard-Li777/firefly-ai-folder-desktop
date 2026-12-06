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

import { verifyVisualVocabWithOmniCli } from '../visual-vocab-txn'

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
})
