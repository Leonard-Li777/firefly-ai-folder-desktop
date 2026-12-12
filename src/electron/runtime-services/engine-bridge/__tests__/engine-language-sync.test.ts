import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockAppState } = vi.hoisted(() => ({
  mockAppState: { userDataDir: '' }
}))

vi.mock('electron', () => ({
  app: {
    on: vi.fn(),
    isReady: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    getAppPath: vi.fn(() => process.cwd()),
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return mockAppState.userDataDir
      return os.tmpdir()
    })
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  dialog: {
    showErrorBox: vi.fn(),
    showMessageBox: vi.fn()
  },
  powerMonitor: {
    on: vi.fn()
  },
  shell: {
    openPath: vi.fn()
  }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: vi.fn(() => ({
      getValue: vi.fn(),
      onValueChange: vi.fn(() => () => {})
    }))
  }
}))

vi.mock('@app/languages', () => ({
  t: (s: string) => s
}))

import { EngineBridgeService } from '../engine-bridge-service/engine-bridge-service'
import { ENGINE_LANGUAGE_PATH } from '../engine-bridge-service/constants'

describe('EngineBridgeService 语言同步行为测试', () => {
  let tempUserDataDir: string
  let service: EngineBridgeService

  beforeEach(() => {
    tempUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-lang-sync-'))
    mockAppState.userDataDir = tempUserDataDir
    service = new EngineBridgeService()
  })

  afterEach(async () => {
    await service.stop()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    fs.rmSync(tempUserDataDir, { recursive: true, force: true })
  })

  it('syncEngineLanguage 对语言参数执行 trim 并以 JSON POST 至 /api/engine/language', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const ok = await service.syncEngineLanguage('  en-US  ')

    expect(ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain(ENGINE_LANGUAGE_PATH)
    expect(init.method).toBe('POST')
    expect(init.body).toBe(JSON.stringify({ language: 'en-US' }))
  })

  it('syncEngineLanguage 遇到空字符串或纯空白直接返回 false 且不发起网络请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(await service.syncEngineLanguage('')).toBe(false)
    expect(await service.syncEngineLanguage('   ')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('syncEngineLanguage 并发调用时中止在途旧请求，防止乱序覆盖', async () => {
    const signals: AbortSignal[] = []
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal
      signals.push(signal)
      if (signals.length === 1) {
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)

    const p1 = service.syncEngineLanguage('ja-JP')
    const p2 = service.syncEngineLanguage('en-US')

    const [r1, r2] = await Promise.all([p1, p2])
    expect(signals[0].aborted).toBe(true)
    expect(r1).toBe(false)
    expect(r2).toBe(true)
  })

  it('syncEngineLanguage 遇到非 OK 响应或网络异常仅返回 false，绝不抛出未捕获异常', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Internal Error', { status: 500 }))
    )
    expect(await service.syncEngineLanguage('fr-FR')).toBe(false)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED')
      })
    )
    expect(await service.syncEngineLanguage('de-DE')).toBe(false)
  })
})
