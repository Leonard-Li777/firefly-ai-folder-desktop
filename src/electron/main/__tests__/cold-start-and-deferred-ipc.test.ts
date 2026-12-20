import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => ''),
    getVersion: vi.fn(() => '4.2.0'),
    getLocale: vi.fn(() => 'zh-CN'),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn()
  },
  screen: {
    getPrimaryDisplay: vi.fn(() => ({ workAreaSize: { width: 1920, height: 1080 } }))
  },
  dialog: {
    showErrorBox: vi.fn()
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  },
  clipboard: {
    writeText: vi.fn(),
    readText: vi.fn(),
    write: vi.fn()
  },
  shell: {
    openExternal: vi.fn(),
    openPath: vi.fn(),
    showItemInFolder: vi.fn()
  },
  nativeTheme: {
    on: vi.fn(),
    shouldUseDarkColors: false
  },
  Menu: {
    buildFromTemplate: vi.fn(),
    setApplicationMenu: vi.fn()
  },
  Tray: vi.fn(),
  nativeImage: {
    createFromPath: vi.fn()
  },
  net: {
    fetch: vi.fn()
  },
  protocol: {
    handle: vi.fn(),
    registerSchemesAsPrivileged: vi.fn()
  },
  session: {
    defaultSession: {}
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class MockConf {
    store: Record<string, unknown> = {}
    get() {
      return undefined
    }
    set() {}
    has() {
      return false
    }
    delete() {}
    onDidAnyChange() {
      return () => {}
    }
  }
}))
import {
  FatalStartupErrorKey,
  resolveFatalStartupErrorCopy,
  executeFatalStartupError
} from '../../config/fatal-startup-error'
import {
  DEFERRED_IPC_CHANNEL_MANIFEST,
  setupDeferredIPCHandlers,
  getDeferredIpcReady,
  isDeferredTTSActive,
  resetDeferredIpcStateForTest
} from '../ipc-handlers'
import { dispatchEscapeForceClose } from '../window'

describe('Ticket 01: 主进程冷启动瘦身、延迟 IPC 门闩与 Esc 单通道', () => {
  afterEach(() => {
    resetDeferredIpcStateForTest()
    vi.restoreAllMocks()
  })

  it('静态导入门禁：main/index.ts 不得静态导入 @app/languages 或 local-workflow-source', () => {
    const mainIndexPath = path.resolve(__dirname, '../index.ts')
    const source = fs.readFileSync(mainIndexPath, 'utf-8')
    expect(source).not.toMatch(/^\s*import\s+[\s\S]*?from\s+['"]@app\/languages['"]/m)
    expect(source).not.toMatch(/^\s*import\s+[\s\S]*?local-workflow-source/m)
  })

  it('fatal-startup-error: 正常动态翻译返回本地化文案', async () => {
    const copy = await resolveFatalStartupErrorCopy(
      FatalStartupErrorKey.LOCAL_DATA_INIT_FAILED,
      'en-US',
      async () => ({
        createStaticLocaleTranslator: async () => ({
          t: (text: string) => `[EN] ${text}`
        })
      })
    )
    expect(copy.title).toContain('[EN]')
    expect(copy.message).toContain('[EN]')
  })

  it('fatal-startup-error: 动态加载失败时记录 console.error 并返回内置兜底文案', async () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const copy = await resolveFatalStartupErrorCopy(
      FatalStartupErrorKey.CORE_SERVICES_INIT_FAILED,
      'zh-CN',
      async () => {
        throw new Error('chunk missing')
      }
    )
    expect(consoleErrSpy).toHaveBeenCalled()
    expect(copy.title.length).toBeGreaterThan(0)
    expect(copy.message.length).toBeGreaterThan(0)
  })

  it('fatal-startup-error: 非法枚举值经 assertNever 内部兜底，0 unhandled rejection', async () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const copy = await resolveFatalStartupErrorCopy(
      'UNKNOWN_FATAL_KEY' as unknown as FatalStartupErrorKey,
      'zh-CN',
      async () => ({
        createStaticLocaleTranslator: async () => ({
          t: (text: string) => text
        })
      })
    )
    expect(consoleErrSpy).toHaveBeenCalled()
    expect(copy.title.length).toBeGreaterThan(0)
    expect(copy.message.length).toBeGreaterThan(0)
  })

  it('executeFatalStartupError: 自动化模式跳过模态框并立即 exit(1)，交互模式弹出错误框', async () => {
    const destroySplash = vi.fn()
    const showErrorBox = vi.fn()
    const flushLogsBeforeExit = vi.fn()
    const appExit = vi.fn()
    const processExit = vi.fn(() => undefined as never)
    const logError = vi.fn()
    const logWarn = vi.fn()

    await executeFatalStartupError(FatalStartupErrorKey.TEST_MODE_INIT_FAILED, new Error('boom'), {
      isAutomated: true,
      resolveLocale: () => 'zh-CN',
      destroySplash,
      showErrorBox,
      flushLogsBeforeExit,
      appExit,
      processExit,
      logError,
      logWarn,
      loadStaticLocale: async () => ({
        createStaticLocaleTranslator: async () => ({ t: s => s })
      })
    })
    expect(destroySplash).toHaveBeenCalledTimes(1)
    expect(showErrorBox).not.toHaveBeenCalled()
    expect(flushLogsBeforeExit).toHaveBeenCalledTimes(1)
    expect(appExit).toHaveBeenCalledWith(1)
    expect(processExit).toHaveBeenCalledWith(1)

    await executeFatalStartupError(
      FatalStartupErrorKey.LOCAL_DATA_INIT_FAILED,
      new Error('boom2'),
      {
        isAutomated: false,
        resolveLocale: () => 'zh-CN',
        destroySplash,
        showErrorBox,
        flushLogsBeforeExit,
        appExit,
        processExit,
        logError,
        logWarn,
        loadStaticLocale: async () => ({
          createStaticLocaleTranslator: async () => ({ t: s => s })
        })
      }
    )
    expect(showErrorBox).toHaveBeenCalledTimes(1)
    expect(appExit).toHaveBeenCalledTimes(2)
    expect(processExit).toHaveBeenCalledTimes(2)
  })

  it('DEFERRED_IPC_CHANNEL_MANIFEST 与 tts / av-enhance-ipc / external-api 实际注册通道 100% 匹配', () => {
    const handlersDir = path.resolve(__dirname, '../ipc-handlers')
    const ttsSource = fs.readFileSync(path.join(handlersDir, 'tts.ts'), 'utf-8')
    const avSource = fs.readFileSync(path.join(handlersDir, 'av-enhance-ipc.ts'), 'utf-8')
    const extSource = fs.readFileSync(path.join(handlersDir, 'external-api.ts'), 'utf-8')

    const extractMatches = (src: string, regex: RegExp): string[] => {
      const out: string[] = []
      let m: RegExpExecArray | null
      while ((m = regex.exec(src)) !== null) {
        out.push(m[1])
      }
      return out.sort()
    }

    const ttsActual = extractMatches(ttsSource, /ipcMain\.handle\(\s*['"](tts:[^'"]+)['"]/g)
    const avChannelsBlock =
      avSource.match(/export const AV_ENHANCE_CHANNELS\s*=\s*\{([\s\S]*?)\}\s*as const/)?.[1] ?? ''
    const avActual = extractMatches(avChannelsBlock, /['"](av-enhance:[^'"]+)['"]/g)
    const extActual = extractMatches(
      extSource,
      /ipcMain\.handle\(\s*['"](external-api:[^'"]+)['"]/g
    )

    expect([...DEFERRED_IPC_CHANNEL_MANIFEST.tts].sort()).toEqual(ttsActual)
    expect([...DEFERRED_IPC_CHANNEL_MANIFEST['av-enhance-ipc']].sort()).toEqual(
      Array.from(new Set(avActual)).sort()
    )
    expect([...DEFERRED_IPC_CHANNEL_MANIFEST['external-api']].sort()).toEqual(extActual)
  })

  it('setupDeferredIPCHandlers: 模块加载/中途注册失败时回滚 removeHandler 并挂拒绝存根 [IPC_SETUP_FAILED:<module>]', async () => {
    const registered = new Map<string, (...args: any[]) => any>()
    const removed: string[] = []
    const fakeIpc = {
      handle: vi.fn((ch: string, fn: (...args: any[]) => any) => {
        registered.set(ch, fn)
      }),
      removeHandler: vi.fn((ch: string) => {
        removed.push(ch)
        registered.delete(ch)
      })
    }

    const readyPromise = setupDeferredIPCHandlers({
      ipc: fakeIpc,
      loaders: {
        tts: async () => ({
          registerTTSIPCHandlers: () => {
            fakeIpc.handle('tts:synthesize-chunk', async () => 'partial')
            throw new Error('tts half-way boom')
          },
          isTTSActive: () => true
        }),
        'av-enhance-ipc': async () => {
          throw new Error('av import failed')
        },
        'external-api': async () => ({
          registerExternalApiIPCHandlers: () => {
            for (const ch of DEFERRED_IPC_CHANNEL_MANIFEST['external-api']) {
              fakeIpc.handle(ch, async () => ({ ok: true }))
            }
          }
        })
      }
    })

    await expect(readyPromise).resolves.toBeUndefined()
    await expect(getDeferredIpcReady()).resolves.toBeUndefined()

    // tts 与 av-enhance-ipc 均应触发 removeHandler 并挂载拒绝存根
    for (const ch of DEFERRED_IPC_CHANNEL_MANIFEST.tts) {
      expect(removed).toContain(ch)
      const stub = registered.get(ch)
      expect(typeof stub).toBe('function')
      await expect(stub!()).rejects.toThrow('[IPC_SETUP_FAILED:tts]')
    }
    for (const ch of DEFERRED_IPC_CHANNEL_MANIFEST['av-enhance-ipc']) {
      expect(removed).toContain(ch)
      const stub = registered.get(ch)
      expect(typeof stub).toBe('function')
      await expect(stub!()).rejects.toThrow('[IPC_SETUP_FAILED:av-enhance-ipc]')
    }
    // external-api 正常注册不受影响
    expect(await registered.get('external-api:get-status')!()).toEqual({ ok: true })
    expect(isDeferredTTSActive()).toBe(false)
  })

  it('setupDeferredIPCHandlers: stub 注册自身抛错时不阻塞 deferredIpcReady 收敛且记录 warn', async () => {
    const warns: string[] = []
    const throwingIpc = {
      handle: vi.fn(() => {
        throw new Error('duplicate handler conflict')
      }),
      removeHandler: vi.fn()
    }

    const ready = setupDeferredIPCHandlers({
      ipc: throwingIpc,
      onWarn: msg => warns.push(msg),
      loaders: {
        tts: async () => {
          throw new Error('tts boom')
        },
        'av-enhance-ipc': async () => ({
          registerAvEnhanceIPCHandlers: () => {}
        }),
        'external-api': async () => ({
          registerExternalApiIPCHandlers: () => {}
        })
      }
    })

    await expect(ready).resolves.toBeUndefined()
    expect(warns.some(m => m.includes('deferred module tts failed'))).toBe(true)
    expect(warns.some(m => m.includes('deferred stub registration failed'))).toBe(true)
  })

  it('window.ts Esc 单通道: 仅通过 webContents.send("preview:force-close") 触发，不调用 executeJavaScript', () => {
    const send = vi.fn()
    const executeJavaScript = vi.fn()
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send,
        executeJavaScript
      }
    } as any

    expect(dispatchEscapeForceClose(fakeWin)).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('preview:force-close')
    expect(executeJavaScript).not.toHaveBeenCalled()

    const destroyedWin = {
      isDestroyed: () => true,
      webContents: { isDestroyed: () => true, send, executeJavaScript }
    } as any
    expect(dispatchEscapeForceClose(destroyedWin)).toBe(false)
  })
})
