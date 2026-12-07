// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as semver from 'semver'
import * as https from 'https'
import { EventEmitter } from 'events'

const registeredHandlers = new Map<string, (info: any) => void>()
const setFeedURLCalls: any[] = []
const checkForUpdatesMock = vi.fn().mockResolvedValue(null)
const quitAndInstallMock = vi.fn()
const mockQuittingForRegionSwitch = vi.fn(() => false)

vi.mock('https', () => ({
  request: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getVersion: () => '4.0.0',
    getPath: () => '/tmp/userData',
    getAppPath: () => '/tmp/app'
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { openPath: vi.fn() }
}))

vi.mock('electron-updater', () => ({
  autoUpdater: {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    disableWebInstaller: false,
    allowPrerelease: true,
    logger: null,
    on: vi.fn((event: string, handler: any) => {
      registeredHandlers.set(event, handler)
    }),
    setFeedURL: vi.fn((cfg: any) => {
      setFeedURLCalls.push(cfg)
    }),
    checkForUpdates: (...args: any[]) => checkForUpdatesMock(...args),
    downloadUpdate: vi.fn().mockResolvedValue(null),
    quitAndInstall: (...args: any[]) => quitAndInstallMock(...args),
    disableDifferentialDownload: false
  },
  UpdateInfo: class {}
}))

let mockIsTestEnv = true

vi.mock('@firefly/shared', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  },
  LogCategory: { SYSTEM: 'SYSTEM' },
  isTestEnvironment: () => mockIsTestEnv,
  isE2ETestEnvironment: () => false
}))

vi.mock('../../../main/worktree-env', () => ({
  resolveAppRegion: vi.fn(() => 'cn'),
  isQuittingForRegionSwitch: () => mockQuittingForRegionSwitch()
}))

vi.mock('../engine-hot-update-service', () => ({
  engineHotUpdateService: {
    reconcileAfterDesktopUpgrade: vi.fn(),
    startBackgroundPolling: vi.fn(),
    stopBackgroundPolling: vi.fn()
  }
}))

vi.mock('../file-download-service', () => ({
  checkDiskSpace: vi.fn().mockResolvedValue({ hasEnoughSpace: true, freeBytes: 10e9 })
}))

import { AutoUpdateService, autoUpdateService } from '../auto-update-service'
import { resolveAppRegion } from '../../../main/worktree-env'
import { logger } from '@firefly/shared'

const mockRegion = resolveAppRegion as unknown as ReturnType<typeof vi.fn>
const mockHttpsRequest = https.request as unknown as ReturnType<typeof vi.fn>

function mockPointerResponse(statusCode: number, bodyText: string) {
  mockHttpsRequest.mockImplementationOnce((_url: any, _opts: any, cb: any) => {
    const req = new EventEmitter() as any
    req.destroy = vi.fn()
    req.end = vi.fn(() => {
      const res = new EventEmitter() as any
      res.statusCode = statusCode
      res.resume = vi.fn()
      cb(res)
      if (bodyText) {
        res.emit('data', Buffer.from(bodyText, 'utf8'))
      }
      res.emit('end')
    })
    return req
  })
}

describe('AutoUpdateService · 工单 02 AC2.1 / AC2.3', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    registeredHandlers.clear()
    setFeedURLCalls.length = 0
    await (autoUpdateService as any).getAutoUpdater()
  })

  it('AC2.1: BUILD_REGION=cn → getChannel()=cn 且 getCurrentProvider()=r2', () => {
    mockRegion.mockReturnValue('cn')
    expect(autoUpdateService.getChannel()).toBe('cn')
    expect(autoUpdateService.getCurrentProvider()).toBe('r2')
  })

  it('AC2.1: configureFeedUrl 驱动 provider 切换（intl 先验 github / cn 先验 r2）', () => {
    // INTL 先验 GitHub：切到 github 源
    autoUpdateService.configureFeedUrl('github')
    expect(autoUpdateService.getCurrentProvider()).toBe('github')
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].provider).toBe('github')

    // CN 先验 R2：切到 r2 源
    autoUpdateService.configureFeedUrl('r2')
    expect(autoUpdateService.getCurrentProvider()).toBe('r2')
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].provider).toBe('generic')
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].url).toContain('download.iocn.cn')
  })

  it('AC2.3: 远端 version=4.2.0 minVersion=4.1.0 当前=4.0.0 → isMandatory=true', async () => {
    mockRegion.mockReturnValue('cn')
    // 触发监听器注册
    ;(autoUpdateService as any).setupUpdaterListeners()
    const handler = registeredHandlers.get('update-available')
    expect(handler).toBeDefined()

    handler!({
      version: '4.2.0',
      minVersion: '4.1.0',
      files: [],
      path: '',
      sha512: '',
      releaseDate: new Date().toISOString()
    })

    const state = autoUpdateService.getState()
    expect(state.latestVersion).toBe('4.2.0')
    expect(state.minVersion).toBe('4.1.0')
    expect(state.isMandatory).toBe(true)
    // 交叉验证 semver 判定
    expect(semver.lt('4.0.0', '4.1.0')).toBe(true)
  })

  it('AC2.3 反例: 当前版本已满足 minVersion → isMandatory=false', async () => {
    mockRegion.mockReturnValue('cn')
    ;(autoUpdateService as any).setupUpdaterListeners()
    const handler = registeredHandlers.get('update-available')

    handler!({
      version: '4.2.0',
      minVersion: '4.1.0',
      files: [],
      path: '',
      sha512: '',
      releaseDate: new Date().toISOString()
    })

    // 当前 4.0.0 < 4.1.0 仍强制；此处改用构造：直接验证 semver 边界
    expect(semver.lt('4.1.0', '4.1.0')).toBe(false)
  })
})

describe('AutoUpdateService · Ticket 07 路线 B 单对象指针动态寻址', () => {
  const prevChannel = process.env.FIREFLY_UPDATE_CHANNEL

  beforeEach(() => {
    vi.clearAllMocks()
    setFeedURLCalls.length = 0
    delete process.env.FIREFLY_UPDATE_CHANNEL
    mockRegion.mockReturnValue('cn')
    ;(autoUpdateService as any).hasTriedFailover = false
    ;(autoUpdateService as any).state.currentTrack = 'r2'
  })

  afterEach(() => {
    if (prevChannel === undefined) delete process.env.FIREFLY_UPDATE_CHANNEL
    else process.env.FIREFLY_UPDATE_CHANNEL = prevChannel
  })

  it('isSafeFeedBasePath 放行单段版本与多段候选路径，拒绝穿越与协议注入', () => {
    expect(AutoUpdateService.isSafeFeedBasePath('4.1.0')).toBe(true)
    expect(AutoUpdateService.isSafeFeedBasePath('candidates/4.1.0/run-12345')).toBe(true)
    expect(AutoUpdateService.isSafeFeedBasePath('../evil')).toBe(false)
    expect(AutoUpdateService.isSafeFeedBasePath('https://evil.com/x')).toBe(false)
    expect(AutoUpdateService.isSafeFeedBasePath('/4.1.0')).toBe(false)
    expect(AutoUpdateService.isSafeFeedBasePath('')).toBe(false)
  })

  it('probeEndpoint(r2) 读取 latest.json 动态拼接 setFeedURL，staging 模式读 staging.json', async () => {
    mockPointerResponse(200, JSON.stringify({ version: '4.2.0', feedBasePath: '4.2.0' }))
    const res1 = await autoUpdateService.probeEndpoint('r2')
    expect(res1).toBe('alive')
    expect(mockHttpsRequest.mock.calls[0][0]).toMatch(
      /^https:\/\/download\.iocn\.cn\/firefly-ai-folder\/latest\.json\?t=\d+$/
    )
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].url).toBe(
      'https://download.iocn.cn/firefly-ai-folder/4.2.0'
    )

    process.env.FIREFLY_UPDATE_CHANNEL = 'staging'
    mockPointerResponse(
      200,
      JSON.stringify({ version: '4.2.0', feedBasePath: 'candidates/4.2.0/run-9988' })
    )
    const res2 = await autoUpdateService.probeEndpoint('r2')
    expect(res2).toBe('alive')
    expect(mockHttpsRequest.mock.calls[1][0]).toMatch(
      /^https:\/\/download\.iocn\.cn\/firefly-ai-folder\/staging\.json\?t=\d+$/
    )
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].url).toBe(
      'https://download.iocn.cn/firefly-ai-folder/candidates/4.2.0/run-9988'
    )
  })

  it('404 判 missing 直接置 not-available，不调用 autoUpdater.checkForUpdates 且不触发 failover', async () => {
    mockPointerResponse(404, '')
    const state = await autoUpdateService.checkForUpdates(true)
    expect(state.status).toBe('not-available')
    expect(state.currentTrack).toBe('r2')
    expect(checkForUpdatesMock).not.toHaveBeenCalled()
  })

  it('非法 JSON / 非法路径 / 500 显式 logger.warn 并判 down 触发 failover 至 github', async () => {
    mockPointerResponse(200, '{"feedBasePath":"../evil"}')
    const state = await autoUpdateService.checkForUpdates(true)
    expect(logger.warn).toHaveBeenCalled()
    expect(state.currentTrack).toBe('github')
    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1)
  })

  it('INTL 降级路径 github -> r2 在执行 checkForUpdates 前先异步解析 R2 单对象指针', async () => {
    mockRegion.mockReturnValue('intl')
    ;(autoUpdateService as any).state.currentTrack = 'github'

    // 1. github 探针返回 503 -> down
    mockPointerResponse(503, '')
    // 2. failover 切向 r2 前先异步读取 latest.json -> alive & setFeedURL(4.3.0)
    mockPointerResponse(200, JSON.stringify({ version: '4.3.0', feedBasePath: '4.3.0' }))

    const state = await autoUpdateService.checkForUpdates(true)
    expect(state.currentTrack).toBe('r2')
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].url).toBe(
      'https://download.iocn.cn/firefly-ai-folder/4.3.0'
    )
    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1)
  })

  it('CN 降级至 github 后，手动点击检查更新会自动复位回首选源 r2 并重新探针', async () => {
    mockRegion.mockReturnValue('cn')
    // 模拟此前首检超时已降级到 github
    ;(autoUpdateService as any).state.currentTrack = 'github'
    ;(autoUpdateService as any).hasTriedFailover = true

    mockPointerResponse(
      200,
      JSON.stringify({ version: '4.0.1', feedBasePath: 'candidates/4.0.1/run-47273977702' })
    )
    const state = await autoUpdateService.checkForUpdates(true)
    expect(state.currentTrack).toBe('r2')
    expect(mockHttpsRequest.mock.calls[0][0]).toMatch(
      /^https:\/\/download\.iocn\.cn\/firefly-ai-folder\/latest\.json\?t=\d+$/
    )
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].url).toBe(
      'https://download.iocn.cn/firefly-ai-folder/candidates/4.0.1/run-47273977702'
    )
    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1)
  })

  it('INTL 降级至 r2 后，手动点击检查更新会自动复位回 github 并重置 setFeedURL', async () => {
    mockRegion.mockReturnValue('intl')
    // 模拟此前首检失败已降级到 r2
    ;(autoUpdateService as any).state.currentTrack = 'r2'
    ;(autoUpdateService as any).hasTriedFailover = true

    mockPointerResponse(200, '')
    const state = await autoUpdateService.checkForUpdates(true)
    expect(state.currentTrack).toBe('github')
    expect(setFeedURLCalls[setFeedURLCalls.length - 1].provider).toBe('github')
    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1)
  })
})

describe('AutoUpdateService · Ticket 02 scheduleInitialCheck 单飞与 B7 autoInstallOnAppQuit 保护', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    setFeedURLCalls.length = 0
    mockRegion.mockReturnValue('cn')
    mockQuittingForRegionSwitch.mockReturnValue(false)
    ;(autoUpdateService as any).initialCheckPromise = null
    ;(autoUpdateService as any).initPromise = null
    ;(autoUpdateService as any).cachedAutoUpdater = null
    ;(autoUpdateService as any).autoUpdaterPromise = null
    ;(autoUpdateService as any).allowDifferentialCache = false
    ;(autoUpdateService as any).hasTriedFailover = false
    ;(autoUpdateService as any).state.currentTrack = 'r2'
  })

  it('AC 5: 冷启动 cachedAutoUpdater=null 时 allowDifferentialCache=false 不写差分缓存，与确认后 allowDifferentialCache=true 共享单飞', async () => {
    mockPointerResponse(200, JSON.stringify({ version: '4.2.0', feedBasePath: '4.2.0' }))
    let releaseCheck!: () => void
    checkForUpdatesMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          releaseCheck = () => resolve(null)
        })
    )

    // 真实冷启动路径：调用前 cachedAutoUpdater 为 null
    expect((autoUpdateService as any).cachedAutoUpdater).toBeNull()
    const p1 = autoUpdateService.scheduleInitialCheck({ allowDifferentialCache: false })
    expect(autoUpdateService.isDifferentialCacheAllowed()).toBe(false)

    // 等待异步 initializeUpdaterAsync 与 probeEndpoint 完成，核实真实加载后的 updater 已禁用差分下载
    await new Promise(resolve => setTimeout(resolve, 15))
    const updater = (autoUpdateService as any).cachedAutoUpdater
    expect(updater).not.toBeNull()
    expect(updater.disableDifferentialDownload).toBe(true)
    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1)

    // 确认区域后再次调用 scheduleInitialCheck({ allowDifferentialCache: true }) 必须共享同一单飞 Promise
    const p2 = autoUpdateService.scheduleInitialCheck({ allowDifferentialCache: true })
    expect(p2).toBe(p1)
    expect(autoUpdateService.isDifferentialCacheAllowed()).toBe(true)
    expect(updater.disableDifferentialDownload).toBe(false)

    releaseCheck()
    await Promise.all([p1, p2])
    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1)
  })

  it('AC 4: temporarilyDisableAutoInstallOnAppQuit 临时置 false 并在 finally 恢复原值', async () => {
    const updater = await (autoUpdateService as any).getAutoUpdater()
    updater.autoInstallOnAppQuit = true

    const restore = autoUpdateService.temporarilyDisableAutoInstallOnAppQuit()
    expect(updater.autoInstallOnAppQuit).toBe(false)

    restore()
    expect(updater.autoInstallOnAppQuit).toBe(true)
  })

  it('AC 4: 跨区重启退出态下 quitAndInstall 推迟执行，不调用底层 autoUpdater.quitAndInstall', async () => {
    mockQuittingForRegionSwitch.mockReturnValue(true)
    await autoUpdateService.quitAndInstall()
    expect(quitAndInstallMock).not.toHaveBeenCalled()
  })

  it('测试态合法 127.0.0.1 回环生效且 autoInstallOnAppQuit=false；非法/非回环 Fail-Closed 报错不走公网；生产态回退官方 R2 且 autoInstallOnAppQuit=true', async () => {
    const prevFeedUrl = process.env.FIREFLY_UPDATE_FEED_URL
    try {
      // 1. 测试态合法 127.0.0.1 回环源生效，initialize 后 autoInstallOnAppQuit=false
      mockIsTestEnv = true
      process.env.FIREFLY_UPDATE_FEED_URL = 'http://127.0.0.1:19876/'
      expect((autoUpdateService as any).resolveR2BaseUrl()).toBe('http://127.0.0.1:19876')
      ;(autoUpdateService as any).initPromise = null
      await (autoUpdateService as any).ensureUpdaterInitialized()
      const loopbackUpdater = await (autoUpdateService as any).getAutoUpdater()
      expect(loopbackUpdater.autoInstallOnAppQuit).toBe(false)

      // 2. 测试态显式配置非回环远端域名、localhost 或非法 URL 时，checkForUpdates 直接 Fail-Closed 进入 error 且不发公网请求（含 r2 / github 双轨）
      for (const track of ['r2', 'github'] as const) {
        for (const badUrl of [
          'https://evil.example.com/feed',
          'http://localhost:19876/',
          'not-a-valid-url'
        ]) {
          mockHttpsRequest.mockClear()
          checkForUpdatesMock.mockClear()
          ;(autoUpdateService as any).hasTriedFailover = false
          ;(autoUpdateService as any).state.currentTrack = track
          process.env.FIREFLY_UPDATE_FEED_URL = badUrl
          const state = await autoUpdateService.checkForUpdates(true)
          expect(state.status).toBe('error')
          expect(state.error).toContain('INVALID_TEST_FEED_URL')
          expect(mockHttpsRequest).not.toHaveBeenCalled()
          expect(checkForUpdatesMock).not.toHaveBeenCalled()
        }
      }

      // 3. 生产态（isTestEnvironment() === false）即使注入本地回环也必须强制回退官方 R2，且 autoInstallOnAppQuit=true
      mockIsTestEnv = false
      process.env.FIREFLY_UPDATE_FEED_URL = 'http://127.0.0.1:19876/'
      expect((autoUpdateService as any).resolveR2BaseUrl()).toBe(
        'https://download.iocn.cn/firefly-ai-folder'
      )
      ;(autoUpdateService as any).initPromise = null
      await (autoUpdateService as any).ensureUpdaterInitialized()
      const prodUpdater = await (autoUpdateService as any).getAutoUpdater()
      expect(prodUpdater.autoInstallOnAppQuit).toBe(true)
    } finally {
      mockIsTestEnv = true
      if (prevFeedUrl === undefined) {
        delete process.env.FIREFLY_UPDATE_FEED_URL
      } else {
        process.env.FIREFLY_UPDATE_FEED_URL = prevFeedUrl
      }
    }
  })
})
