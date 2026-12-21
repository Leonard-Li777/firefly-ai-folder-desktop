// @vitest-environment node

import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const {
  mockSetAsDefaultProtocolClient,
  mockOpenExternal,
  mockAutoUpdater,
  mockSend,
  mockGetAllWindows
} = vi.hoisted(() => {
  const send = vi.fn()
  return {
    mockSetAsDefaultProtocolClient: vi.fn(),
    mockOpenExternal: vi.fn().mockResolvedValue(undefined),
    mockSend: send,
    mockGetAllWindows: vi.fn(() => [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }
    ]),
    mockAutoUpdater: {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      disableWebInstaller: false,
      disableDifferentialDownload: false,
      logger: null,
      on: vi.fn(),
      setFeedURL: vi.fn(),
      checkForUpdates: vi.fn().mockResolvedValue(null),
      downloadUpdate: vi.fn().mockResolvedValue(null),
      quitAndInstall: vi.fn()
    }
  }
})

vi.mock('electron', () => ({
  app: {
    getVersion: () => '4.1.0',
    getPath: () => '/tmp/firefly-store-gate-test',
    getAppPath: () => '/tmp/firefly-store-gate-app',
    isPackaged: true,
    setAsDefaultProtocolClient: mockSetAsDefaultProtocolClient
  },
  BrowserWindow: {
    getAllWindows: mockGetAllWindows
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn()
  },
  shell: {
    openExternal: mockOpenExternal,
    openPath: vi.fn()
  },
  nativeTheme: {
    shouldUseDarkColors: false,
    themeSource: 'system'
  },
  clipboard: {
    writeText: vi.fn(),
    readText: vi.fn(() => ''),
    write: vi.fn()
  },
  dialog: {
    showOpenDialog: vi.fn(),
    showMessageBox: vi.fn()
  },
  screen: {
    getPrimaryDisplay: vi.fn(() => ({ workAreaSize: { width: 1920, height: 1080 } }))
  },
  powerMonitor: {
    on: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('electron-updater', () => ({
  autoUpdater: mockAutoUpdater,
  UpdateInfo: class {}
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    },
    isTestEnvironment: () => false,
    getSiteDomain: (region: 'cn' | 'intl') =>
      region === 'cn' ? 'https://firefly.example.cn' : 'https://firefly.example.com'
  }
})

vi.mock('../../../main/worktree-env', async importOriginal => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    resolveAppRegion: vi.fn(() => 'cn')
  }
})

vi.mock('../file-download-service', async importOriginal => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    checkDiskSpace: vi.fn(() => ({ sufficient: true, requiredBytes: 0, availableBytes: 9e9 }))
  }
})

vi.mock('../shutdown-coordinator', () => ({
  runShutdownSequence: vi.fn(),
  runShutdownSequenceWithOverallTimeout: vi.fn()
}))

import {
  resolveDistributionUpdatePolicy,
  getDistributionUpdatePolicy,
  __resetDistributionPolicyForTest,
  isFsAccessDeniedError
} from '../distribution-channel'
import { AutoUpdateService } from '../auto-update-service'
import { EngineHotUpdateService } from '../engine-hot-update-service/engine-hot-update-service'
import { shouldBypassDevHotEngine } from '../../../main/worktree-env'
import { deepLinkManager } from '../../../main/deep-link'
import { isAllowedExternalUrl, handleOpenDownloadPage } from '../../../main/ipc-handlers/misc'
import { emitFsAccessDeniedIfNeeded } from '../../../main/ipc-handlers/file'
import {
  MS_STORE_PDP_URI,
  MS_STORE_PRODUCT_ID,
  MS_STORE_WEB_URL,
  isStoreManagedState,
  canUseStandaloneUpdater,
  type UpdateStatePayload
} from '../../../../shared/types/update-state'

function withEnv(
  patch: { windowsStore?: boolean; flatpakId?: string },
  fn: () => void | Promise<void>
): Promise<void> | void {
  const originalWindowsStore = (process as { windowsStore?: boolean }).windowsStore
  const originalFlatpakId = process.env.FLATPAK_ID

  const restore = () => {
    if (originalWindowsStore === undefined) {
      delete (process as { windowsStore?: boolean }).windowsStore
    } else {
      ;(process as { windowsStore?: boolean }).windowsStore = originalWindowsStore
    }
    if (originalFlatpakId === undefined) {
      delete process.env.FLATPAK_ID
    } else {
      process.env.FLATPAK_ID = originalFlatpakId
    }
    __resetDistributionPolicyForTest()
  }

  if (patch.windowsStore === undefined) {
    delete (process as { windowsStore?: boolean }).windowsStore
  } else {
    ;(process as { windowsStore?: boolean }).windowsStore = patch.windowsStore
  }

  if (patch.flatpakId === undefined) {
    delete process.env.FLATPAK_ID
  } else {
    process.env.FLATPAK_ID = patch.flatpakId
  }
  __resetDistributionPolicyForTest()

  try {
    const res = fn()
    if (res && typeof (res as Promise<void>).finally === 'function') {
      return (res as Promise<void>).finally(restore)
    }
    restore()
    return res
  } catch (err) {
    restore()
    throw err
  }
}

describe('V4.1 免费版商店渠道更新闸门与权限降级（工单 01）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockOpenExternal.mockResolvedValue(undefined)
    __resetDistributionPolicyForTest()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    __resetDistributionPolicyForTest()
  })

  // --------------------------------------------------------------------------
  // AC-1 / AC-2 / AC-3：分发渠道策略解析
  // --------------------------------------------------------------------------
  describe('resolveDistributionUpdatePolicy & getDistributionUpdatePolicy', () => {
    it('AC-1: process.windowsStore === true 解析为 msix 商店托管态且允许下载模块资源', () => {
      const policy = resolveDistributionUpdatePolicy({}, { windowsStore: true })
      expect(policy).toEqual({
        channel: 'msix',
        managedByStore: true,
        allowModularResourceDownload: true
      })
    })

    it('AC-2: FLATPAK_ID 非空解析为 flatpak 商店托管态且允许下载模块资源', () => {
      const policy = resolveDistributionUpdatePolicy(
        { FLATPAK_ID: 'net.aifolder.FireflyAIFolder' },
        { windowsStore: false }
      )
      expect(policy).toEqual({
        channel: 'flatpak',
        managedByStore: true,
        allowModularResourceDownload: true
      })
    })

    it('AC-3: 默认环境解析为 standalone 非托管态', () => {
      const policy = resolveDistributionUpdatePolicy({}, { windowsStore: false })
      expect(policy).toEqual({
        channel: 'standalone',
        managedByStore: false,
        allowModularResourceDownload: true
      })
    })

    it('getDistributionUpdatePolicy 进程内缓存生效且可通过 __resetDistributionPolicyForTest 重置', () => {
      withEnv({ windowsStore: true }, () => {
        const first = getDistributionUpdatePolicy()
        expect(first.channel).toBe('msix')
        expect(first.managedByStore).toBe(true)
        // 修改 env 但不 reset，缓存保持不变
        process.env.FLATPAK_ID = 'net.aifolder.FireflyAIFolder'
        delete (process as { windowsStore?: boolean }).windowsStore
        expect(getDistributionUpdatePolicy().channel).toBe('msix')
        // reset 后重新解析
        __resetDistributionPolicyForTest()
        expect(getDistributionUpdatePolicy().channel).toBe('flatpak')
      })
    })
  })

  // --------------------------------------------------------------------------
  // AC-1 & AC-2：AutoUpdateService 商店模式全路径短路 + 构造阶段必填字段 + 强更豁免
  // --------------------------------------------------------------------------
  describe('AutoUpdateService 商店更新闸门', () => {
    for (const channel of ['msix', 'flatpak'] as const) {
      it(`${channel}: 构造阶段即注入 distributionChannel / managedByStore（未调 initialize 直接 getState 完整）`, () => {
        const svc = new AutoUpdateService({
          channel,
          managedByStore: true,
          allowModularResourceDownload: true
        })
        const state = svc.getState()
        expect(state.distributionChannel).toBe(channel)
        expect(state.managedByStore).toBe(true)
        expect(state.autoUpdateEnabled).toBe(false)
        expect(state.status).toBe('idle')
        expect(state.isMandatory).toBe(false)
      })

      it(`${channel}: initialize / scheduleInitialCheck / checkForUpdates / startDownload / quitAndInstall 全部短路且 0 网络请求`, async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
        const svc = new AutoUpdateService({
          channel,
          managedByStore: true,
          allowModularResourceDownload: true
        })

        svc.initialize()
        await svc.scheduleInitialCheck({ allowDifferentialCache: false })
        const checked = await svc.checkForUpdates(true)
        await svc.startDownload()
        await svc.quitAndInstall()

        expect(checked.status).toBe('idle')
        expect(checked.managedByStore).toBe(true)
        expect(checked.distributionChannel).toBe(channel)
        expect(checked.isMandatory).toBe(false)

        expect(mockAutoUpdater.setFeedURL).not.toHaveBeenCalled()
        expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled()
        expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled()
        expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled()
        expect(fetchSpy).not.toHaveBeenCalled()
      })

      it(`${channel}: 即使注入更高 minVersion，isMandatory 仍恒为 false`, () => {
        const svc = new AutoUpdateService({
          channel,
          managedByStore: true,
          allowModularResourceDownload: true
        })
        const isMandatory = (svc as any).evaluateMandatoryUpdate('9.9.9')
        expect(isMandatory).toBe(false)
        expect(svc.getState().isMandatory).toBe(false)
      })
    }

    it('standalone: 构造阶段 managedByStore 为 false 且 distributionChannel 为 standalone', () => {
      const svc = new AutoUpdateService({
        channel: 'standalone',
        managedByStore: false,
        allowModularResourceDownload: true
      })
      const state = svc.getState()
      expect(state.distributionChannel).toBe('standalone')
      expect(state.managedByStore).toBe(false)
      expect(state.autoUpdateEnabled).toBe(true)
    })
  })

  // --------------------------------------------------------------------------
  // AC-1 & AC-2：EngineHotUpdateService 商店模式全路径短路 + 0 磁盘写 / 0 网络请求
  // --------------------------------------------------------------------------
  describe('EngineHotUpdateService 商店热更新闸门', () => {
    for (const channel of ['msix', 'flatpak'] as const) {
      it(`${channel}: 所有热更新入口短路、getActiveExecutableOverride 恒为 null、0 网络与 0 写盘`, async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
        const mkdirSpy = vi.spyOn(fs.promises, 'mkdir')
        const writeFileSpy = vi.spyOn(fs.promises, 'writeFile')

        const svc = new EngineHotUpdateService({
          updatePolicy: {
            channel,
            managedByStore: true,
            allowModularResourceDownload: true
          }
        })

        svc.registerRuntimeAdapter('firefly-omni', {
          stop: vi.fn().mockResolvedValue(undefined),
          start: vi.fn().mockResolvedValue(undefined),
          healthCheck: vi.fn().mockResolvedValue(true)
        })

        expect(svc.getActiveExecutableOverride('firefly-omni')).toBeNull()
        expect(svc.isBaselineDegraded('firefly-omni')).toBe(false)

        await svc.reconcileActiveSlotsOnStartup()
        await svc.reconcileAfterDesktopUpgrade({
          newDesktopVersion: '4.1.0',
          bundledVersions: { 'firefly-omni': '1.0.0' }
        })
        const repairRes = await svc.enqueueBackgroundRepair('firefly-omni', async () => {
          throw new Error('should not run')
        })
        const swapRes = await svc.hotSwapEngine('firefly-omni', {
          slotPath: '/tmp/slot',
          version: '9.9.9',
          executableRelativePath: 'omni'
        } as any)
        const singleRes = await svc.checkAndApplyHotUpdate('firefly-omni')
        const allRes = await svc.checkAllEngines()
        svc.startBackgroundPolling()

        expect(repairRes).toEqual({
          engineId: 'firefly-omni',
          status: 'failed',
          reason: 'managed_by_store'
        })
        expect(swapRes).toEqual({ swapped: false, terminalState: 'idle' })
        expect(singleRes).toEqual({
          engineId: 'firefly-omni',
          action: 'skipped_or_rejected',
          reason: 'managed_by_store'
        })
        expect(allRes).toEqual([
          { engineId: 'firefly-omni', action: 'skipped_or_rejected', reason: 'managed_by_store' },
          {
            engineId: 'firefly-ai-engine',
            action: 'skipped_or_rejected',
            reason: 'managed_by_store'
          }
        ])
        expect(fetchSpy).not.toHaveBeenCalled()
        expect(mkdirSpy).not.toHaveBeenCalled()
        expect(writeFileSpy).not.toHaveBeenCalled()
      })
    }

    it('local_dev_runtime: 开发态默认短路远端热更新、getActiveExecutableOverride 恒为 null、0 网络与 0 写盘', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
      const mkdirSpy = vi.spyOn(fs.promises, 'mkdir')
      const writeFileSpy = vi.spyOn(fs.promises, 'writeFile')

      const svc = new EngineHotUpdateService({
        updatePolicy: {
          channel: 'standalone',
          managedByStore: false,
          allowModularResourceDownload: true
        },
        bypassInLocalDev: true
      })

      svc.registerRuntimeAdapter('firefly-ai-engine', {
        stop: vi.fn().mockResolvedValue(undefined),
        start: vi.fn().mockResolvedValue(undefined),
        healthCheck: vi.fn().mockResolvedValue(true)
      })

      expect(svc.getActiveExecutableOverride('firefly-ai-engine')).toBeNull()
      expect(svc.getActiveExecutableOverride('firefly-omni')).toBeNull()
      expect(svc.isBaselineDegraded('firefly-ai-engine')).toBe(false)
      expect(svc.getShellUpgradeFlags()).toEqual({
        needsShellUpgrade: false,
        hasBrokenEngine: false
      })

      await svc.reconcileActiveSlotsOnStartup()
      await svc.reconcileAfterDesktopUpgrade({
        newDesktopVersion: '4.1.0',
        bundledVersions: { 'firefly-ai-engine': '1.0.11' }
      })
      const repairRes = await svc.enqueueBackgroundRepair('firefly-ai-engine', async () => {
        throw new Error('should not run')
      })
      const swapRes = await svc.hotSwapEngine('firefly-ai-engine', {
        slotPath: '/tmp/slot',
        version: '9.9.9',
        executableRelativePath: 'firefly-ai-engine.exe'
      } as any)
      const singleRes = await svc.checkAndApplyHotUpdate('firefly-ai-engine')
      const allRes = await svc.checkAllEngines()
      svc.startBackgroundPolling()

      expect(repairRes).toEqual({
        engineId: 'firefly-ai-engine',
        status: 'failed',
        reason: 'local_dev_runtime'
      })
      expect(swapRes).toEqual({ swapped: false, terminalState: 'idle' })
      expect(singleRes).toEqual({
        engineId: 'firefly-ai-engine',
        action: 'skipped_or_rejected',
        reason: 'local_dev_runtime'
      })
      expect(allRes).toEqual([
        { engineId: 'firefly-omni', action: 'skipped_or_rejected', reason: 'local_dev_runtime' },
        {
          engineId: 'firefly-ai-engine',
          action: 'skipped_or_rejected',
          reason: 'local_dev_runtime'
        }
      ])
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mkdirSpy).not.toHaveBeenCalled()
      expect(writeFileSpy).not.toHaveBeenCalled()
    })

    it('shouldBypassDevHotEngine 与 FIREFLY_ALLOW_DEV_HOT_ENGINE=1 真实分支联动', async () => {
      const { app } = await import('electron')
      const prevIsPackaged = app.isPackaged
      const prevNodeEnv = process.env.NODE_ENV
      const prevVitest = process.env.VITEST
      const prevInt = process.env.IS_INTEGRATION_TEST
      const prevAllow = process.env.FIREFLY_ALLOW_DEV_HOT_ENGINE
      try {
        delete process.env.NODE_ENV
        delete process.env.VITEST
        delete process.env.IS_INTEGRATION_TEST
        delete process.env.FIREFLY_ALLOW_DEV_HOT_ENGINE

        // 打包生产态恒为 false（不误伤线上热更新）
        ;(app as any).isPackaged = true
        expect(shouldBypassDevHotEngine()).toBe(false)

        // 未打包本地开发态默认短路远端热更新
        ;(app as any).isPackaged = false
        expect(shouldBypassDevHotEngine()).toBe(true)
        const devSvc = new EngineHotUpdateService({
          updatePolicy: {
            channel: 'standalone',
            managedByStore: false,
            allowModularResourceDownload: true
          }
        })
        expect(devSvc.getActiveExecutableOverride('firefly-ai-engine')).toBeNull()
        expect(await devSvc.checkAndApplyHotUpdate('firefly-ai-engine')).toEqual({
          engineId: 'firefly-ai-engine',
          action: 'skipped_or_rejected',
          reason: 'local_dev_runtime'
        })

        // 显式设置 FIREFLY_ALLOW_DEV_HOT_ENGINE=1 时开发态放行远端热更新
        process.env.FIREFLY_ALLOW_DEV_HOT_ENGINE = '1'
        expect(shouldBypassDevHotEngine()).toBe(false)
        const fetchProbe = vi.fn().mockRejectedValue(new Error('probe_reached_fetch'))
        const allowSvc = new EngineHotUpdateService({
          updatePolicy: {
            channel: 'standalone',
            managedByStore: false,
            allowModularResourceDownload: true
          },
          fetchEnvelope: fetchProbe
        })
        const res = await allowSvc.checkAndApplyHotUpdate('firefly-ai-engine', {
          bundledVersion: '1.0.0'
        })
        expect(fetchProbe).toHaveBeenCalledTimes(1)
        expect(res.reason).not.toBe('local_dev_runtime')
        expect(res.action).toBe('fetch_error')
      } finally {
        ;(app as any).isPackaged = prevIsPackaged
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = prevNodeEnv
        if (prevVitest === undefined) delete process.env.VITEST
        else process.env.VITEST = prevVitest
        if (prevInt === undefined) delete process.env.IS_INTEGRATION_TEST
        else process.env.IS_INTEGRATION_TEST = prevInt
        if (prevAllow === undefined) delete process.env.FIREFLY_ALLOW_DEV_HOT_ENGINE
        else process.env.FIREFLY_ALLOW_DEV_HOT_ENGINE = prevAllow
      }
    })
  })

  // --------------------------------------------------------------------------
  // AC-1 / AC-2 / AC-3：DeepLink 协议注册门禁
  // --------------------------------------------------------------------------
  describe('deep-link registerProtocol 渠道门禁', () => {
    it('AC-1: MSIX 下跳过 app.setAsDefaultProtocolClient（调用 0 次）', () => {
      withEnv({ windowsStore: true }, () => {
        deepLinkManager.registerProtocol()
        expect(mockSetAsDefaultProtocolClient).not.toHaveBeenCalled()
      })
    })

    it('AC-2: Flatpak 下跳过 app.setAsDefaultProtocolClient（调用 0 次）', () => {
      withEnv({ flatpakId: 'net.aifolder.FireflyAIFolder' }, () => {
        deepLinkManager.registerProtocol()
        expect(mockSetAsDefaultProtocolClient).not.toHaveBeenCalled()
      })
    })

    it('AC-3: standalone 下正常调用 app.setAsDefaultProtocolClient', () => {
      withEnv({}, () => {
        deepLinkManager.registerProtocol()
        expect(mockSetAsDefaultProtocolClient).toHaveBeenCalledTimes(1)
        expect(mockSetAsDefaultProtocolClient).toHaveBeenCalledWith('firefly')
      })
    })
  })

  // --------------------------------------------------------------------------
  // AC-4：外链白名单严格精确全等 + open-download-page 主进程策略门禁
  // --------------------------------------------------------------------------
  describe('misc.ts 外链协议白名单与下载页闸门', () => {
    it('isAllowedExternalUrl 允许 http/https 与严格精确全等的 MS_STORE_PDP_URI', () => {
      expect(MS_STORE_PDP_URI).toBe(`ms-windows-store://pdp/?ProductId=${MS_STORE_PRODUCT_ID}`)
      expect(isAllowedExternalUrl(MS_STORE_PDP_URI)).toBe(true)
      expect(isAllowedExternalUrl(MS_STORE_WEB_URL)).toBe(true)
      expect(
        isAllowedExternalUrl('https://github.com/Leonard-Li777/firefly-ai-folder-desktop')
      ).toBe(true)
      expect(isAllowedExternalUrl('http://localhost:3000')).toBe(true)
    })

    it('isAllowedExternalUrl 严格拒绝前缀/参数/大小写/编码变体与危险协议', () => {
      expect(isAllowedExternalUrl(`${MS_STORE_PDP_URI}&extra=1`)).toBe(false)
      expect(isAllowedExternalUrl(`${MS_STORE_PDP_URI}/`)).toBe(false)
      expect(isAllowedExternalUrl(MS_STORE_PDP_URI.toUpperCase())).toBe(false)
      expect(isAllowedExternalUrl('ms-windows-store://pdp/?ProductId=%39PNFBHMK00BX')).toBe(false)
      expect(isAllowedExternalUrl('ms-windows-store://home')).toBe(false)
      expect(isAllowedExternalUrl('file:///C:/Windows/System32/calc.exe')).toBe(false)
      expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false)
      expect(isAllowedExternalUrl(' https://example.com ')).toBe(false)
      expect(isAllowedExternalUrl('')).toBe(false)
    })

    it('handleOpenDownloadPage: MSIX 打开 MS_STORE_PDP_URI，失败时回退 MS_STORE_WEB_URL', async () => {
      await withEnv({ windowsStore: true }, async () => {
        await handleOpenDownloadPage()
        expect(mockOpenExternal).toHaveBeenCalledTimes(1)
        expect(mockOpenExternal).toHaveBeenCalledWith(MS_STORE_PDP_URI)

        mockOpenExternal.mockClear()
        mockOpenExternal.mockRejectedValueOnce(new Error('no handler'))
        await handleOpenDownloadPage()
        expect(mockOpenExternal).toHaveBeenNthCalledWith(1, MS_STORE_PDP_URI)
        expect(mockOpenExternal).toHaveBeenNthCalledWith(2, MS_STORE_WEB_URL)
      })
    })

    it('handleOpenDownloadPage: Flatpak 静默返回不打开外部链接', async () => {
      await withEnv({ flatpakId: 'net.aifolder.FireflyAIFolder' }, async () => {
        await handleOpenDownloadPage()
        expect(mockOpenExternal).not.toHaveBeenCalled()
      })
    })

    it('handleOpenDownloadPage: standalone 保持官网下载页跳转', async () => {
      await withEnv({}, async () => {
        await handleOpenDownloadPage()
        expect(mockOpenExternal).toHaveBeenCalledTimes(1)
        expect(mockOpenExternal).toHaveBeenCalledWith('https://firefly.example.cn/download')
      })
    })
  })

  // --------------------------------------------------------------------------
  // 权限降级结构化事件：isFsAccessDeniedError & emitFsAccessDeniedIfNeeded
  // --------------------------------------------------------------------------
  describe('文件系统权限降级识别与 app:fs-access-denied 派发', () => {
    it('MSIX/Windows 下 EACCES 与 EPERM 触发 app:fs-access-denied 广播', () => {
      withEnv({ windowsStore: true }, () => {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' })
        expect(emitFsAccessDeniedIfNeeded(err, 'C:\\Users\\demo\\Documents')).toBe(true)
        expect(mockSend).toHaveBeenCalledWith('app:fs-access-denied', {
          code: 'FS_ACCESS_DENIED',
          channel: 'msix'
        })
      })
    })

    it('Flatpak 下 /media、/mnt、/run/media 路径的 ENOENT 视为沙箱拒访，普通路径 ENOENT 不误报', () => {
      withEnv({ flatpakId: 'net.aifolder.FireflyAIFolder' }, () => {
        const enoent = Object.assign(new Error('not found'), { code: 'ENOENT' })
        expect(emitFsAccessDeniedIfNeeded(enoent, '/run/media/user/usb')).toBe(true)
        expect(mockSend).toHaveBeenCalledWith('app:fs-access-denied', {
          code: 'FS_ACCESS_DENIED',
          channel: 'flatpak'
        })

        mockSend.mockClear()
        expect(isFsAccessDeniedError(enoent, '//media/usb', 'flatpak')).toBe(true)
        expect(isFsAccessDeniedError(enoent, '/media/../home/user', 'flatpak')).toBe(false)
        expect(isFsAccessDeniedError(enoent, '/home/user/docs', 'flatpak')).toBe(false)
        expect(emitFsAccessDeniedIfNeeded(enoent, '/home/user/docs')).toBe(false)
        expect(mockSend).not.toHaveBeenCalled()
      })
    })
  })

  // --------------------------------------------------------------------------
  // AC-4：共享类型模块零 Electron / Node 依赖校验 & Fail-Closed 辅助函数
  // --------------------------------------------------------------------------
  describe('shared/types/update-state.ts 纯度与 Fail-Closed 守卫', () => {
    it('src/shared/types/update-state.ts 不含任何 electron 或 node:* 依赖导入', () => {
      const targetFile = path.resolve(__dirname, '../../../../shared/types/update-state.ts')
      const source = fs.readFileSync(targetFile, 'utf8')
      expect(source).not.toMatch(/from\s+['"](?:electron|node:)/)
      expect(source).not.toMatch(/require\s*\(\s*['"](?:electron|node:)/)
    })

    it('Fail-Closed: null 状态与 managedByStore=true 均禁止 standalone 更新交互', () => {
      expect(isStoreManagedState(null)).toBe(false)
      expect(canUseStandaloneUpdater(null)).toBe(false)

      const base: UpdateStatePayload = {
        status: 'available',
        currentVersion: '4.1.0',
        latestVersion: '4.2.0',
        minVersion: '4.2.0',
        isMandatory: true,
        progress: null,
        error: null,
        currentTrack: 'r2',
        downloadedFilePath: null,
        releaseNotes: null,
        releaseDate: null,
        distributionChannel: 'msix',
        managedByStore: true,
        autoUpdateEnabled: false
      }
      expect(isStoreManagedState(base)).toBe(true)
      expect(canUseStandaloneUpdater(base)).toBe(false)

      const standalone: UpdateStatePayload = {
        ...base,
        distributionChannel: 'standalone',
        managedByStore: false,
        autoUpdateEnabled: true
      }
      expect(isStoreManagedState(standalone)).toBe(false)
      expect(canUseStandaloneUpdater(standalone)).toBe(true)
    })
  })
})
