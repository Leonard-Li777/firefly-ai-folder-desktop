// @vitest-environment node

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockState = vi.hoisted(() => ({
  userDataDir: '',
  languageConfirmed: true,
  defaultLanguage: 'zh-CN',
  hasEverLoggedIn: false,
  deviceAuthToken: '',
  offlineLicense: null as string | null,
  updateValueSpy: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => mockState.userDataDir || os.tmpdir()),
    getAppPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => '4.0.0'),
    getName: vi.fn(() => 'firefly-ai-folder'),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
    quit: vi.fn(),
    exit: vi.fn(),
    relaunch: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    releaseSingleInstanceLock: vi.fn(),
    commandLine: { appendSwitch: vi.fn() }
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  powerMonitor: {
    on: vi.fn(),
    off: vi.fn()
  },
  dialog: {
    showErrorBox: vi.fn(),
    showMessageBoxSync: vi.fn()
  },
  shell: {
    openPath: vi.fn(),
    openExternal: vi.fn()
  },
  session: {
    defaultSession: { webRequest: {} }
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn()
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    }
  }
})

vi.mock('../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: (key: string) => {
        if (key === 'LANGUAGE_CONFIRMED') return mockState.languageConfirmed
        if (key === 'DEFAULT_LANGUAGE') return mockState.defaultLanguage
        if (key === 'HAS_EVER_LOGGED_IN') return mockState.hasEverLoggedIn
        if (key === 'DEVICE_AUTH_TOKEN') return mockState.deviceAuthToken
        if (key === 'OFFLINE_LICENSE') return mockState.offlineLicense
        return undefined
      },
      updateValue: vi.fn(async (key: string, val: unknown) => {
        mockState.updateValueSpy(key, val)
        if (key === 'HAS_EVER_LOGGED_IN') mockState.hasEverLoggedIn = Boolean(val)
        if (key === 'DEVICE_AUTH_TOKEN') mockState.deviceAuthToken = String(val ?? '')
      })
    })
  }
}))

import { ERR_REGION_UNRESOLVED, createRegionUnresolvedError } from '@firefly/shared'
import {
  _resetCachedInfoForTesting,
  applyConfirmedRegionState,
  getMountedDbRegion,
  type AppRegion
} from '../worktree-env'
import {
  isDatabaseGateReady,
  isActivationEstablishedSync,
  bootRegion,
  B7_STEP_BUDGETS_MS,
  B7_WATCHDOG_TIMEOUT_MS,
  markUserInitiatedQuit,
  markSystemShutdown,
  prepareRegionSwitchRelaunch,
  scheduleRegionSwitchRelaunch,
  shouldPerformRegionRelaunch,
  cleanRelaunchArgs,
  executeSingleFlightRelaunch,
  acquireSingleInstanceLockWithRetry,
  clearRendererStorageForRegionSwitch,
  _resetRegionLifecycleForTesting
} from '../region-lifecycle'
import {
  DatabaseNotReadyError,
  ERR_DATABASE_NOT_READY,
  ERR_DB_PROBE_FAILED,
  createDbProbeFailedError
} from '../../runtime-services/database/region-db-probe'
import { databaseService } from '../../runtime-services/database/database-service'
import { registerSafeIpcHandler } from '../ipc-handlers/safe-ipc-handler'

function confirmRegion(region: AppRegion): void {
  applyConfirmedRegionState({
    version: 1,
    region,
    confirmedBy: 'login',
    confirmedAt: new Date().toISOString(),
    accountLinked: false
  })
}

describe('Ticket 02 · 数据库门控、bootRegion、安全 IPC 与 B7 优雅重启', () => {
  let tmpDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-region-lifecycle-'))
    mockState.userDataDir = tmpDir
    mockState.languageConfirmed = true
    mockState.defaultLanguage = 'zh-CN'
    mockState.hasEverLoggedIn = false
    mockState.deviceAuthToken = ''
    mockState.offlineLicense = null
    mockState.updateValueSpy.mockClear()
    delete process.env.FIREFLY_TEST_REAL_AUTH_GATE
    _resetCachedInfoForTesting()
    _resetRegionLifecycleForTesting()
  })

  afterEach(() => {
    _resetRegionLifecycleForTesting()
    _resetCachedInfoForTesting()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  describe('AC 1 · LANGUAGE_CONFIRMED=true && REGION_CONFIRMED=false 期间零落盘与双门控', () => {
    it('isDatabaseGateReady 返回 false，tryEnsureInitialized 返回 false，ensureInitialized 抛 DatabaseNotReadyError，initializeFullServices 不提前执行且 0 个 .db 文件', async () => {
      mockState.languageConfirmed = true
      // REGION_CONFIRMED 保持 false（默认未确认态）
      expect(isDatabaseGateReady()).toBe(false)

      const service = databaseService
      expect(service.tryEnsureInitialized()).toBe(false)
      await expect(service.ensureInitialized()).rejects.toThrow(DatabaseNotReadyError)

      try {
        await service.ensureInitialized()
        expect.unreachable('ensureInitialized 必须抛 DatabaseNotReadyError')
      } catch (err: any) {
        expect(err).toBeInstanceOf(DatabaseNotReadyError)
        expect(err.code).toBe(ERR_DATABASE_NOT_READY)
      }

      // 核验 initializeFullServices() 与 runDeferredStartupChain() 门控均置于 setInitializationPhaseStarted(true) 之前早退
      const initSource = fs.readFileSync(path.resolve(__dirname, '../initialization.ts'), 'utf8')
      const fnIdx = initSource.indexOf('export async function initializeFullServices()')
      expect(fnIdx).toBeGreaterThan(-1)
      const fnHead = initSource.slice(fnIdx, fnIdx + 600)
      const gateIdx = fnHead.indexOf('if (!isDatabaseGateReady())')
      const startedIdx = fnHead.indexOf('setInitializationPhaseStarted(true)')
      expect(gateIdx).toBeGreaterThan(-1)
      expect(startedIdx).toBeGreaterThan(gateIdx)

      const dbFiles = fs.readdirSync(tmpDir).filter(name => name.endsWith('.db'))
      expect(dbFiles.length).toBe(0)
    })

    it('仅当 LANGUAGE_CONFIRMED=true 且 REGION_CONFIRMED=true 时 isDatabaseGateReady 返回 true', () => {
      confirmRegion('cn')
      mockState.languageConfirmed = false
      expect(isDatabaseGateReady()).toBe(false)

      mockState.languageConfirmed = true
      expect(isDatabaseGateReady()).toBe(true)
    })

    it('真实门禁模式下：全新安装无激活证据返回 false；存量老用户命中区域 .db 自动回填 HAS_EVER_LOGGED_IN；登出后凭 HAS_EVER_LOGGED_IN 仍放行建库', async () => {
      process.env.FIREFLY_TEST_REAL_AUTH_GATE = '1'
      try {
        confirmRegion('cn')
        mockState.languageConfirmed = true
        expect(isActivationEstablishedSync(tmpDir)).toBe(false)
        expect(isDatabaseGateReady()).toBe(false)

        // 模拟存量老用户升级：已有区域主库但未写 HAS_EVER_LOGGED_IN、无 Token、非离线
        const dbPath = path.join(tmpDir, 'firefly-ai-folder_v4_cn.db')
        fs.writeFileSync(dbPath, 'legacy-db')
        expect(isDatabaseGateReady()).toBe(true)
        await Promise.resolve()
        expect(mockState.updateValueSpy).toHaveBeenCalledWith('HAS_EVER_LOGGED_IN', true)
        expect(mockState.hasEverLoggedIn).toBe(true)

        // 模拟登出并删库（或切区后新库不存在），但 HAS_EVER_LOGGED_IN 仍为 true -> 依然满足门控
        fs.unlinkSync(dbPath)
        mockState.deviceAuthToken = ''
        expect(isDatabaseGateReady()).toBe(true)

        // 核验 region-lifecycle.ts 无顶层 DeviceBindService 导入、worktree-env.ts 零 ConfigOrchestrator 耦合
        const lifecycleSource = fs.readFileSync(
          path.resolve(__dirname, '../region-lifecycle.ts'),
          'utf8'
        )
        expect(lifecycleSource).not.toMatch(/import\s+.*DeviceBindService/)
        const worktreeSource = fs.readFileSync(
          path.resolve(__dirname, '../worktree-env.ts'),
          'utf8'
        )
        expect(worktreeSource).not.toMatch(/ConfigOrchestrator/)
      } finally {
        delete process.env.FIREFLY_TEST_REAL_AUTH_GATE
      }
    })
  })

  describe('AC 2 · bootRegion 入口强断言与共享互斥锁', () => {
    it('非法 cause 抛 ERR_REGION_UNRESOLVED', async () => {
      confirmRegion('cn')
      await expect(
        bootRegion('cn', {
          language: 'zh-CN',
          cause: 'illegal_cause' as any,
          initCoreFn: vi.fn()
        })
      ).rejects.toThrow(ERR_REGION_UNRESOLVED)
    })

    it('未确认区域或 requireConfirmedRegion() !== region 时抛 ERR_REGION_UNRESOLVED', async () => {
      // 未确认态
      await expect(
        bootRegion('cn', {
          language: 'zh-CN',
          cause: 'confirmed_cold_start',
          initCoreFn: vi.fn()
        })
      ).rejects.toThrow(ERR_REGION_UNRESOLVED)

      // 已确认 cn 但传入 intl
      confirmRegion('cn')
      await expect(
        bootRegion('intl', {
          language: 'en-US',
          cause: 'first_activation',
          initCoreFn: vi.fn()
        })
      ).rejects.toThrow(ERR_REGION_UNRESOLVED)
    })

    it('跨 cause 共享同一互斥锁串行执行，且仅在 hasDbFn()=true 时写入 mountedDbRegion', async () => {
      confirmRegion('intl')
      const events: string[] = []
      let releaseFirst!: () => void

      const firstInit = vi.fn(
        () =>
          new Promise<void>(resolve => {
            events.push('first:start')
            releaseFirst = () => {
              events.push('first:end')
              resolve()
            }
          })
      )
      const secondInit = vi.fn(async () => {
        events.push('second:run')
      })

      const p1 = bootRegion('intl', {
        language: 'en-US',
        cause: 'confirmed_cold_start',
        initCoreFn: firstInit,
        hasDbFn: () => false
      })
      const p2 = bootRegion('intl', {
        language: 'en-US',
        cause: 'first_activation',
        initCoreFn: secondInit,
        hasDbFn: () => true
      })

      // 第二次调用必须等待第一次释放互斥锁
      await Promise.resolve()
      expect(events).toEqual(['first:start'])
      expect(getMountedDbRegion()).toBeNull()

      releaseFirst()
      await Promise.all([p1, p2])

      expect(events).toEqual(['first:start', 'first:end', 'second:run'])
      expect(getMountedDbRegion()).toBe('intl')
    })

    it('AC-6: bootRegion 建库完成后主动刷新托盘与双协议白名单，单点抛错仅 warn 不阻断收尾', async () => {
      const { logger } = await import('@firefly/shared')
      confirmRegion('cn')
      const trayRefresh = vi.fn().mockResolvedValue(undefined)
      const localMediaRefresh = vi.fn().mockRejectedValue(new Error('local-media-refresh-boom'))
      const thumbRefresh = vi.fn().mockResolvedValue(undefined)

      await expect(
        bootRegion('cn', {
          language: 'zh-CN',
          cause: 'first_activation',
          initCoreFn: vi.fn().mockResolvedValue(undefined),
          hasDbFn: () => true,
          postDbReadyRefreshers: {
            tray: trayRefresh,
            localMedia: localMediaRefresh,
            thumb: thumbRefresh
          }
        })
      ).resolves.toBeUndefined()

      expect(getMountedDbRegion()).toBe('cn')
      expect(trayRefresh).toHaveBeenCalledTimes(1)
      expect(localMediaRefresh).toHaveBeenCalledTimes(1)
      expect(thumbRefresh).toHaveBeenCalledTimes(1)
      expect(logger.warn).toHaveBeenCalledTimes(1)
    })
  })

  describe('AC 3 · registerSafeIpcHandler 结构化单信封错误映射', () => {
    it('统一将 DatabaseNotReadyError / ERR_REGION_UNRESOLVED / ERR_DB_PROBE_FAILED 映射为 { ok: false, code } 不 rethrow', async () => {
      const handlers = new Map<string, (...args: any[]) => any>()
      const fakeIpcMain = {
        handle: (channel: string, listener: (...args: any[]) => any) => {
          handlers.set(channel, listener)
        }
      }

      registerSafeIpcHandler(
        'test:db-not-ready',
        async () => {
          throw new DatabaseNotReadyError('未确认区域')
        },
        fakeIpcMain
      )
      registerSafeIpcHandler(
        'test:region-unresolved',
        async () => {
          throw createRegionUnresolvedError('区域尚未确认')
        },
        fakeIpcMain
      )
      registerSafeIpcHandler(
        'test:db-probe-failed',
        async () => {
          throw createDbProbeFailedError('BUSY')
        },
        fakeIpcMain
      )
      registerSafeIpcHandler(
        'test:unexpected',
        async () => {
          throw new Error('ordinary failure')
        },
        fakeIpcMain
      )

      const res1 = await handlers.get('test:db-not-ready')!({} as any)
      expect(res1).toMatchObject({ ok: false, code: ERR_DATABASE_NOT_READY })

      const res2 = await handlers.get('test:region-unresolved')!({} as any)
      expect(res2).toMatchObject({ ok: false, code: ERR_REGION_UNRESOLVED })

      const res3 = await handlers.get('test:db-probe-failed')!({} as any)
      expect(res3).toMatchObject({ ok: false, code: ERR_DB_PROBE_FAILED })

      await expect(handlers.get('test:unexpected')!({} as any)).rejects.toThrow('ordinary failure')
    })
  })

  describe('AC 4 · B7 两阶段优雅重启、看门狗预算、抢锁重试与白名单清理', () => {
    it('硬断言 sum(B7 各步超时) < 20_000ms 看门狗上限', () => {
      const totalStepBudgetMs = Object.values(B7_STEP_BUDGETS_MS).reduce((sum, v) => sum + v, 0)
      expect(B7_WATCHDOG_TIMEOUT_MS).toBe(20_000)
      expect(totalStepBudgetMs).toBeLessThan(B7_WATCHDOG_TIMEOUT_MS)
    })

    it('用户主动退出与系统关机均优先于 relaunchScheduled', () => {
      const quitSpy = vi.fn()
      prepareRegionSwitchRelaunch({ fallbackDelayMs: 5_000, quitFn: quitSpy })
      expect(shouldPerformRegionRelaunch()).toBe(true)

      markUserInitiatedQuit()
      expect(shouldPerformRegionRelaunch()).toBe(false)
      expect(scheduleRegionSwitchRelaunch(quitSpy)).toBe(false)
      expect(quitSpy).not.toHaveBeenCalled()

      _resetRegionLifecycleForTesting()
      prepareRegionSwitchRelaunch({ fallbackDelayMs: 5_000, quitFn: quitSpy })
      markSystemShutdown()
      expect(shouldPerformRegionRelaunch()).toBe(false)
      expect(scheduleRegionSwitchRelaunch(quitSpy)).toBe(false)
    })

    it('executeSingleFlightRelaunch 单飞并清洗 --squirrel* / --updated / firefly:// 参数', () => {
      const callOrder: string[] = []
      const fakeApp = {
        releaseSingleInstanceLock: vi.fn(() => callOrder.push('releaseLock')),
        relaunch: vi.fn(() => callOrder.push('relaunch')),
        exit: vi.fn(() => callOrder.push('exit'))
      }

      const cleaned = cleanRelaunchArgs([
        '/path/to/electron',
        '--squirrel-firstrun',
        '--updated',
        'firefly://open?id=1',
        '--user-flag=keep'
      ])
      expect(cleaned).toEqual(['--user-flag=keep'])

      const first = executeSingleFlightRelaunch({
        appLike: fakeApp,
        argv: [
          '/path/to/electron',
          '--squirrel-updated',
          '--updated',
          'firefly://auth/callback',
          '--lang=en'
        ],
        appImagePath: '/opt/Firefly.AppImage'
      })
      const second = executeSingleFlightRelaunch({ appLike: fakeApp })

      expect(first).toBe(true)
      expect(second).toBe(false)
      expect(callOrder).toEqual(['releaseLock', 'relaunch', 'exit'])
      expect(fakeApp.relaunch).toHaveBeenCalledWith({
        args: ['--lang=en'],
        execPath: '/opt/Firefly.AppImage'
      })
      expect(fakeApp.exit).toHaveBeenCalledWith(0)
    })

    it('新进程单实例锁抢占按 100ms 步进最多重试 5s（覆盖成功与耗尽）', () => {
      let attempt = 0
      const sleepCalls: number[] = []
      const ok = acquireSingleInstanceLockWithRetry(
        {
          requestSingleInstanceLock: () => {
            attempt += 1
            return attempt >= 4
          }
        },
        {
          maxWaitMs: 5_000,
          stepMs: 100,
          sleepSync: ms => sleepCalls.push(ms)
        }
      )
      expect(ok).toBe(true)
      expect(attempt).toBe(4)
      expect(sleepCalls).toEqual([100, 100, 100])

      const exhaustedSleeps: number[] = []
      const fail = acquireSingleInstanceLockWithRetry(
        { requestSingleInstanceLock: () => false },
        {
          maxWaitMs: 5_000,
          stepMs: 100,
          sleepSync: ms => exhaustedSleeps.push(ms)
        }
      )
      expect(fail).toBe(false)
      expect(exhaustedSleeps.length).toBe(50)
      expect(exhaustedSleeps.reduce((a, b) => a + b, 0)).toBe(5_000)
    })

    it('白名单存储清理仅清除 sessionStorage 与 region:/auth:/sb- 前缀，不误删 welcome:* 与 UI 偏好', () => {
      const store = new Map<string, string>([
        ['region:cached', 'cn'],
        ['auth:token', 'secret'],
        ['sb-xyz-auth-token', 'jwt'],
        ['welcome:dismissed', 'true'],
        ['language', 'zh-CN'],
        ['ui:theme', 'dark']
      ])
      const sessionClear = vi.fn()
      const fakeLocalStorage = {
        get length() {
          return store.size
        },
        key(index: number) {
          return Array.from(store.keys())[index] ?? null
        },
        removeItem(k: string) {
          store.delete(k)
        }
      }

      const removed = clearRendererStorageForRegionSwitch({
        sessionStorage: { clear: sessionClear },
        localStorage: fakeLocalStorage
      })

      expect(sessionClear).toHaveBeenCalledTimes(1)
      expect(removed.sort()).toEqual(['auth:token', 'region:cached', 'sb-xyz-auth-token'])
      expect(store.get('welcome:dismissed')).toBe('true')
      expect(store.get('language')).toBe('zh-CN')
      expect(store.get('ui:theme')).toBe('dark')
    })

    it('静态验证 main/quit-coordinator.ts 看门狗超时先 processReaper.cleanup() 再补排 executeSingleFlightRelaunch，且 autoInstallOnAppQuit 在 finally 恢复', () => {
      const indexSource = fs.readFileSync(path.resolve(__dirname, '../index.ts'), 'utf8')
      const quitSource = fs.readFileSync(path.resolve(__dirname, '../quit-coordinator.ts'), 'utf8')

      expect(indexSource).toContain("powerMonitor.on('shutdown'")
      expect(indexSource).toContain('registerQuitCoordinator(')

      const watchdogIdx = quitSource.indexOf('const forceExitTimer = setTimeout')
      expect(watchdogIdx).toBeGreaterThan(-1)
      const watchdogBlock = quitSource.slice(watchdogIdx, watchdogIdx + 950)
      expect(watchdogBlock).toContain('B7_WATCHDOG_TIMEOUT_MS')
      const reaperIdx = watchdogBlock.indexOf('processReaper.cleanup()')
      const relaunchIdx = watchdogBlock.indexOf('executeSingleFlightRelaunch()')
      expect(reaperIdx).toBeGreaterThan(-1)
      expect(relaunchIdx).toBeGreaterThan(reaperIdx)

      expect(quitSource).toContain('temporarilyDisableAutoInstallOnAppQuit()')
      expect(quitSource).toContain('restoreAutoInstallOnQuit()')
      expect(quitSource).toContain('buildRendererStorageWhitelistCleanupScript()')
      expect(quitSource).toContain('B7_STEP_BUDGETS_MS')
    })
  })
})
