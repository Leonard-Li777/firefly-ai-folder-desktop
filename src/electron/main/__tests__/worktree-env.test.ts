import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

let mockIsPackaged = false
let mockAppDataDir = ''
let mockUserDataDir = ''
let mockAppPath = ''
let mockLocale = 'en-US'

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return mockIsPackaged
    },
    getPath: vi.fn((name: string) => {
      if (name === 'appData') return mockAppDataDir
      if (name === 'userData') return mockUserDataDir || mockAppDataDir
      return mockAppDataDir
    }),
    getAppPath: vi.fn(() => mockAppPath),
    getLocale: vi.fn(() => mockLocale),
    getName: vi.fn(() => 'firefly-ai-folder_v4'),
    getVersion: vi.fn(() => '4.0.0'),
    setName: vi.fn(),
    setPath: vi.fn((name: string, val: string) => {
      if (name === 'userData') {
        mockUserDataDir = val
      }
    })
  }
}))

import {
  isLocalDevRuntime,
  initWorktreeEnvironment,
  isPersistedRegionAccountLinked,
  resolveAppRegion,
  getRegionHint,
  requireConfirmedRegion,
  isRegionConfirmed,
  resolveAppRegionState,
  computeCanSwitchInAuth,
  detectTimezoneRegion,
  evaluateAppEnvProbeConflict,
  allocateProbeSeq,
  setLatestRegionProbeResult,
  registerRegionProbeUpdatedListener,
  resolveDefaultLanguageForRegion,
  setPendingAuthRegion,
  resolveAuthTargetRegion,
  beginAuthAttempt,
  getCurrentAuthAttempt,
  isCurrentAttempt,
  getAuthAbortSignal,
  setPendingDeviceToken,
  consumePendingDeviceToken,
  persistRegionJsonAtomic,
  updateRegionPreferenceAtomic,
  readPersistedRegionPreference,
  withRegionPreferenceWriteLock,
  cleanupOrphanRegionTempFiles,
  setSuggestedRegion,
  setPeerDataStatus,
  setRegionSwitchQuitting,
  setRegionConfirmInProgress,
  applyConfirmedRegionState,
  ERR_REGION_UNRESOLVED,
  _setRegionTestHooksForTesting,
  _resetCachedInfoForTesting
} from '../worktree-env'

describe('worktree-env: isLocalDevRuntime', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv }
    mockIsPackaged = false
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    mockIsPackaged = false
    vi.restoreAllMocks()
  })

  it('当 app.isPackaged 为 true 时，无论环境变量为何均一票否决返回 false', () => {
    mockIsPackaged = true
    process.env.NODE_ENV = 'development'
    delete process.env.VITEST

    expect(isLocalDevRuntime()).toBe(false)
  })

  it('当处于单测态 (NODE_ENV=test 或 VITEST) 时，坚决返回 false 避免定时器泄漏', () => {
    mockIsPackaged = false

    process.env.NODE_ENV = 'test'
    expect(isLocalDevRuntime()).toBe(false)

    process.env.NODE_ENV = 'development'
    process.env.VITEST = 'true'
    expect(isLocalDevRuntime()).toBe(false)
  })

  it('当处于集成测试态 (IS_INTEGRATION_TEST=true) 时，返回 false', () => {
    mockIsPackaged = false
    process.env.NODE_ENV = 'development'
    delete process.env.VITEST
    process.env.IS_INTEGRATION_TEST = 'true'

    expect(isLocalDevRuntime()).toBe(false)
  })

  it('当 NODE_ENV=production 时，返回 false', () => {
    mockIsPackaged = false
    process.env.NODE_ENV = 'production'
    delete process.env.VITEST

    expect(isLocalDevRuntime()).toBe(false)
  })

  it('当未打包、非测试、非生产环境时，允许放行返回 true', () => {
    mockIsPackaged = false
    process.env.NODE_ENV = 'development'
    delete process.env.VITEST
    delete process.env.IS_INTEGRATION_TEST

    expect(isLocalDevRuntime()).toBe(true)
  })
})

describe('worktree-env: 统一 userData 目录与主分支/特性分支隔离', () => {
  const originalEnv = { ...process.env }
  let tmpRoot: string

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.APP_REGION
    delete process.env.BUILD_REGION
    delete process.env.WORKTREE_NAME
    mockIsPackaged = false
    mockLocale = 'en-US'
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-env-ud-'))
    mockAppDataDir = path.join(tmpRoot, 'AppData')
    mockUserDataDir = ''
    mockAppPath = path.join(tmpRoot, 'install', 'resources')
    fs.mkdirSync(mockAppDataDir, { recursive: true })
    fs.mkdirSync(mockAppPath, { recursive: true })
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => mockAppPath,
      getTimeZone: () => 'America/New_York',
      getLocale: () => 'en-US'
    })
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    mockIsPackaged = false
    _resetCachedInfoForTesting()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('生产打包模式将 userData 统一为 firefly-ai-folder_v4（不含区域后缀）', () => {
    mockIsPackaged = true
    process.env.APP_REGION = 'cn' // 应被生产启动忽略
    process.env.BUILD_REGION = 'CN' // 应被生产启动忽略

    const info = initWorktreeEnvironment()
    expect(info.appName).toBe('firefly-ai-folder_v4')
    expect(info.userDataDir).toBe(path.join(mockAppDataDir, 'firefly-ai-folder_v4'))
    expect(isRegionConfirmed()).toBe(false)
    expect(process.env.APP_REGION).toBeUndefined()
  })

  it('Layer 2 Test-Profile 打包态仅在 IS_E2E_TEST=true 且 APP_ENV=development 时保留 development', () => {
    mockIsPackaged = true
    process.env.APP_ENV = 'development'
    process.env.IS_E2E_TEST = 'true'

    const info = initWorktreeEnvironment()
    expect(info.appEnv).toBe('development')
    expect(process.env.APP_ENV).toBe('development')
  })

  it('开发态主分支 (main / master) 保留 _[env] 且严禁带 _main/_master 或区域后缀', () => {
    mockIsPackaged = false
    process.env.APP_ENV = 'development'
    process.env.WORKTREE_NAME = 'main'

    const info = initWorktreeEnvironment()
    expect(info.appName).toBe('firefly-ai-folder_v4_development')
    expect(info.appName).not.toContain('_main')
    expect(process.env.WORKTREE_NAME).toBeUndefined()
  })

  it('开发态特性分支 (如 pay) 保留 _[env]_[worktree] 隔离后缀', () => {
    mockIsPackaged = false
    process.env.APP_ENV = 'development'
    process.env.WORKTREE_NAME = 'pay'

    const info = initWorktreeEnvironment()
    expect(info.appName).toBe('firefly-ai-folder_v4_development_pay')
    expect(process.env.WORKTREE_NAME).toBe('pay')
  })

  it('启动期自动清理 userData 目录下遗留的孤儿 .region.*.tmp 文件', () => {
    mockIsPackaged = true
    const unifiedDir = path.join(mockAppDataDir, 'firefly-ai-folder_v4')
    fs.mkdirSync(unifiedDir, { recursive: true })
    const orphan1 = path.join(unifiedDir, '.region.1234.999.tmp')
    const keepFile = path.join(unifiedDir, 'keep.txt')
    fs.writeFileSync(orphan1, 'partial', 'utf8')
    fs.writeFileSync(keepFile, 'ok', 'utf8')

    initWorktreeEnvironment()
    expect(fs.existsSync(orphan1)).toBe(false)
    expect(fs.existsSync(keepFile)).toBe(true)
  })
})

describe('worktree-env: 主进程区域决议状态机与优先级', () => {
  const originalEnv = { ...process.env }
  let tmpRoot: string
  let installRoot: string
  let resourcesDir: string
  let userDataDir: string

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.APP_REGION
    delete process.env.BUILD_REGION
    delete process.env.WORKTREE_NAME
    mockIsPackaged = true
    mockLocale = 'en-US'
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-env-sm-'))
    mockAppDataDir = path.join(tmpRoot, 'AppData')
    installRoot = path.join(tmpRoot, 'Install')
    resourcesDir = path.join(installRoot, 'resources')
    userDataDir = path.join(mockAppDataDir, 'firefly-ai-folder_v4')
    mockUserDataDir = userDataDir
    mockAppPath = resourcesDir
    fs.mkdirSync(resourcesDir, { recursive: true })
    fs.mkdirSync(userDataDir, { recursive: true })
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'America/Los_Angeles',
      getLocale: () => 'en-US'
    })
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    mockIsPackaged = false
    _resetCachedInfoForTesting()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('优先级 1：打包态 app_env.json 压倒 env_override 与普通 region.json；非打包开发态 env_override 压倒 app_env.json', () => {
    fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'cn' }))
    fs.writeFileSync(
      path.join(userDataDir, 'region.json'),
      JSON.stringify({
        version: 1,
        region: 'intl',
        confirmedAt: '2026-12-04T00:00:00.000Z',
        confirmedBy: 'login'
      })
    )

    // 1) 打包态：忽略 env_override，app_env.json 压倒普通 region.json 且锁定 canSwitchInAuth
    mockIsPackaged = true
    process.env.APP_REGION = 'intl'
    initWorktreeEnvironment()
    const packagedState = resolveAppRegionState()
    expect(packagedState.confirmed).toBe(true)
    expect(packagedState.source).toBe('app_env_file')
    expect(packagedState.activeRegion).toBe('cn')
    expect(packagedState.canSwitchInAuth).toBe(false)
    expect(requireConfirmedRegion()).toBe('cn')
    expect(process.env.APP_REGION).toBe('cn')

    // 2) 非打包开发态：env_override 最高优先（压倒 app_env.json 与 region.json）
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'America/Los_Angeles',
      getLocale: () => 'en-US'
    })
    mockIsPackaged = false
    process.env.APP_REGION = 'intl'
    initWorktreeEnvironment()
    const devState = resolveAppRegionState()
    expect(devState.confirmed).toBe(true)
    expect(devState.source).toBe('env_override')
    expect(devState.activeRegion).toBe('intl')
    expect(devState.canSwitchInAuth).toBe(false)
  })

  it('优先级 2：仅非打包态允许 env_override 覆盖 region.json，打包态忽略环境变量', () => {
    fs.writeFileSync(
      path.join(userDataDir, 'region.json'),
      JSON.stringify({
        version: 1,
        region: 'cn',
        confirmedAt: '2026-12-04T00:00:00.000Z',
        confirmedBy: 'login'
      })
    )

    // 非打包态：BUILD_REGION=intl 生效
    mockIsPackaged = false
    process.env.BUILD_REGION = 'intl'
    initWorktreeEnvironment()
    expect(resolveAppRegionState().source).toBe('env_override')
    expect(resolveAppRegionState().activeRegion).toBe('intl')
    expect(resolveAppRegionState().canSwitchInAuth).toBe(false)

    // 打包态：忽略 BUILD_REGION / 操作系统继承 APP_REGION，回落有效 region.json
    _resetCachedInfoForTesting()
    delete process.env.WORKTREE_NAME
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'America/Los_Angeles',
      getLocale: () => 'en-US'
    })
    mockIsPackaged = true
    process.env.APP_REGION = 'intl'
    process.env.BUILD_REGION = 'intl'
    initWorktreeEnvironment()
    const packagedState = resolveAppRegionState()
    expect(packagedState.source).toBe('user_preference')
    expect(packagedState.activeRegion).toBe('cn')
    expect(process.env.APP_REGION).toBe('cn')
  })

  it('优先级 3：region.json 解析忽略未知字段，损坏或版本不匹配时忽略并进入未确认态（不回落 CN）', () => {
    // 含未知字段的合法 v1 文件
    fs.writeFileSync(
      path.join(userDataDir, 'region.json'),
      JSON.stringify({
        version: 1,
        region: 'intl',
        confirmedAt: '2026-12-04T00:00:00.000Z',
        confirmedBy: 'offline_license',
        accountLinked: true,
        futureExtraField: 'ignored'
      })
    )
    const parsed = readPersistedRegionPreference(userDataDir)
    expect(parsed).toEqual({
      version: 1,
      region: 'intl',
      confirmedAt: '2026-12-04T00:00:00.000Z',
      confirmedBy: 'offline_license',
      accountLinked: true
    })

    // 损坏 JSON -> 忽略，不抛错、不回落 CN
    fs.writeFileSync(path.join(userDataDir, 'region.json'), '{broken json', 'utf8')
    fs.writeFileSync(path.join(installRoot, 'app_env.json'), '{also broken', 'utf8')
    initWorktreeEnvironment()
    const state = resolveAppRegionState()
    expect(state.confirmed).toBe(false)
    expect(state.source).toBe('unconfirmed')
    expect(state.activeRegion).toBe('intl') // 跟随测试时区 America/Los_Angeles，绝不回落 CN
    expect(process.env.APP_REGION).toBeUndefined()
    expect(() => requireConfirmedRegion()).toThrowError(ERR_REGION_UNRESOLVED)
  })

  it('读写语义分离：未确认态 getRegionHint 返回建议/待选区域，requireConfirmedRegion 抛 ERR_REGION_UNRESOLVED', () => {
    initWorktreeEnvironment()
    expect(isRegionConfirmed()).toBe(false)
    expect(getRegionHint()).toBe('intl')
    expect(resolveAppRegion()).toBe('intl')
    expect(() => requireConfirmedRegion()).toThrowError(ERR_REGION_UNRESOLVED)

    setSuggestedRegion('cn')
    expect(getRegionHint()).toBe('cn')
    expect(() => requireConfirmedRegion()).toThrowError(ERR_REGION_UNRESOLVED)

    expect(setPendingAuthRegion('intl')).toEqual({ ok: true })
    expect(getRegionHint()).toBe('intl')
  })

  it('时区仲裁：中国大陆时区归 cn，Asia/Shanghai + 港澳台 locale 修正为 intl，海外/UTC 归 intl', () => {
    _setRegionTestHooksForTesting({ getTimeZone: () => 'Asia/Shanghai', getLocale: () => 'zh-CN' })
    expect(detectTimezoneRegion()).toBe('cn')

    _setRegionTestHooksForTesting({ getTimeZone: () => 'Asia/Shanghai', getLocale: () => 'zh-HK' })
    expect(detectTimezoneRegion()).toBe('intl')

    _setRegionTestHooksForTesting({ getTimeZone: () => 'Asia/Shanghai', getLocale: () => 'zh-TW' })
    expect(detectTimezoneRegion()).toBe('intl')

    _setRegionTestHooksForTesting({ getTimeZone: () => 'UTC', getLocale: () => 'zh-CN' })
    expect(detectTimezoneRegion()).toBe('intl')
  })

  it('canSwitchInAuth 唯一谓词全分支覆盖', () => {
    expect(
      computeCanSwitchInAuth({
        source: 'app_env_file',
        confirmedBy: null,
        accountLinked: false,
        isAccountBound: false
      })
    ).toBe(false)
    expect(
      computeCanSwitchInAuth({
        source: 'env_override',
        confirmedBy: null,
        accountLinked: false,
        isAccountBound: false
      })
    ).toBe(false)
    expect(
      computeCanSwitchInAuth({
        source: 'user_preference',
        confirmedBy: 'login',
        accountLinked: false,
        isAccountBound: true
      })
    ).toBe(false)
    expect(
      computeCanSwitchInAuth({
        source: 'user_preference',
        confirmedBy: 'offline_license',
        accountLinked: false,
        isAccountBound: false
      })
    ).toBe(false)
    expect(
      computeCanSwitchInAuth({
        source: 'user_preference',
        confirmedBy: 'offline_license',
        accountLinked: true,
        isAccountBound: false
      })
    ).toBe(false)
    expect(
      computeCanSwitchInAuth({
        source: 'user_preference',
        confirmedBy: 'login',
        accountLinked: false,
        isAccountBound: false
      })
    ).toBe(false)
    expect(
      computeCanSwitchInAuth({
        source: 'unconfirmed',
        confirmedBy: null,
        accountLinked: false,
        isAccountBound: false
      })
    ).toBe(true)
  })

  it('persistRegionJsonAtomic 原子落盘、Windows EPERM/EBUSY 重试与 regionPreferenceWriteLock 串行化', async () => {
    initWorktreeEnvironment()

    // 1. 模拟前两次 rename 遭遇 Windows EBUSY / EPERM，第 3 次成功
    let renameCalls = 0
    const realRename = fs.promises.rename.bind(fs.promises)
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      retryDelayMs: 1,
      rename: (async (src: fs.PathLike, dest: fs.PathLike) => {
        renameCalls++
        if (renameCalls === 1) {
          const e: any = new Error('EBUSY')
          e.code = 'EBUSY'
          throw e
        }
        if (renameCalls === 2) {
          const e: any = new Error('EPERM')
          e.code = 'EPERM'
          throw e
        }
        return realRename(src, dest)
      }) as typeof fs.promises.rename
    })

    await persistRegionJsonAtomic(
      {
        version: 1,
        region: 'cn',
        confirmedAt: '2026-12-04T10:00:00.000Z',
        confirmedBy: 'login'
      },
      userDataDir
    )
    expect(renameCalls).toBe(3)
    expect(readPersistedRegionPreference(userDataDir)?.region).toBe('cn')

    // 2. 串行写锁保证并发写入严格按入队顺序完成且不互相踩踏
    const order: string[] = []
    _setRegionTestHooksForTesting({ getResourcesDir: () => resourcesDir })
    const p1 = withRegionPreferenceWriteLock(async () => {
      order.push('start-1')
      await new Promise(r => setTimeout(r, 25))
      order.push('end-1')
    })
    const p2 = withRegionPreferenceWriteLock(async () => {
      order.push('start-2')
      order.push('end-2')
    })
    await Promise.all([p1, p2])
    expect(order).toEqual(['start-1', 'end-1', 'start-2', 'end-2'])

    // 3. 同异步上下文可重入（在 withRegionPreferenceWriteLock 内调用 persistRegionJsonAtomic 不死锁）与复合读改写
    await withRegionPreferenceWriteLock(async () => {
      await persistRegionJsonAtomic(
        {
          version: 1,
          region: 'intl',
          confirmedAt: '2026-12-04T10:30:00.000Z',
          confirmedBy: 'offline_license',
          accountLinked: false
        },
        userDataDir
      )
    })
    const updated = await updateRegionPreferenceAtomic(
      cur => (cur ? { ...cur, accountLinked: true } : null),
      userDataDir
    )
    expect(updated?.region).toBe('intl')
    expect(updated?.confirmedBy).toBe('offline_license')
    expect(updated?.accountLinked).toBe(true)
    expect(readPersistedRegionPreference(userDataDir)?.accountLinked).toBe(true)

    // 4. cleanupOrphanRegionTempFiles 清理孤儿临时文件
    const orphan = path.join(userDataDir, '.region.9999.1.tmp')
    fs.writeFileSync(orphan, 'orphan', 'utf8')
    cleanupOrphanRegionTempFiles(userDataDir)
    expect(fs.existsSync(orphan)).toBe(false)
  })

  it('AuthAttemptSnapshot 冻结、pendingDeviceToken 内存槽与切 Tab 中止旧认证', () => {
    initWorktreeEnvironment()
    expect(setPendingAuthRegion('cn')).toEqual({ ok: true })
    expect(resolveAuthTargetRegion()).toBe('cn')

    const attempt1 = beginAuthAttempt()
    const signal1 = getAuthAbortSignal()
    expect(attempt1.targetRegion).toBe('cn')
    expect(attempt1.startedWhileSwitchAllowed).toBe(true)
    expect(isCurrentAttempt(attempt1.attemptId)).toBe(true)
    expect(setPendingDeviceToken(attempt1.attemptId, 'tok-cn-1')).toBe(true)

    // 切 Tab 到 intl：旧 signal 立即 abort，旧 attemptId 失效
    expect(setPendingAuthRegion('intl')).toEqual({ ok: true })
    expect(signal1.aborted).toBe(true)
    expect(isCurrentAttempt(attempt1.attemptId)).toBe(false)
    expect(consumePendingDeviceToken(attempt1.attemptId)).toBeNull()
    expect(setPendingDeviceToken(attempt1.attemptId, 'stale-tok')).toBe(false)

    const attempt2 = beginAuthAttempt()
    expect(attempt2.targetRegion).toBe('intl')
    expect(setPendingDeviceToken(attempt2.attemptId, 'tok-intl-2')).toBe(true)
    expect(getCurrentAuthAttempt()?.pendingDeviceToken).toBe('tok-intl-2')
    expect(consumePendingDeviceToken(attempt2.attemptId)).toBe('tok-intl-2')
    // 消费后槽位清空
    expect(consumePendingDeviceToken(attempt2.attemptId)).toBeNull()

    // 锁定/退出/进行中守卫（含 beginAuthAttempt 防并发覆写）
    setRegionConfirmInProgress(true)
    expect(setPendingAuthRegion('cn')).toEqual({ ok: false, code: 'ERR_IN_PROGRESS' })
    expect(() => beginAuthAttempt()).toThrowError('ERR_IN_PROGRESS')
    setRegionConfirmInProgress(false)

    setRegionSwitchQuitting(true)
    expect(setPendingAuthRegion('cn')).toEqual({ ok: false, code: 'ERR_QUITTING' })
    expect(() => beginAuthAttempt()).toThrowError('ERR_QUITTING')
    setRegionSwitchQuitting(false)

    // 已绑定账号时禁止切区
    applyConfirmedRegionState({
      version: 1,
      region: 'cn',
      confirmedAt: '2026-12-04T12:00:00.000Z',
      confirmedBy: 'login'
    })
    expect(setPendingAuthRegion('intl', { isAccountBound: true })).toEqual({
      ok: false,
      code: 'ERR_REGION_LOCKED'
    })
    expect(resolveAuthTargetRegion({ isAccountBound: true })).toBe('cn')

    // app_env_file 锁定时，applyConfirmedRegionState 严禁降级 source 为 user_preference 或跨区切换
    fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'cn' }))
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'America/Los_Angeles',
      getLocale: () => 'en-US'
    })
    initWorktreeEnvironment()
    expect(resolveAppRegionState().source).toBe('app_env_file')
    expect(() =>
      applyConfirmedRegionState({
        version: 1,
        region: 'intl',
        confirmedAt: '2026-12-04T12:00:00.000Z',
        confirmedBy: 'login'
      })
    ).toThrowError('ERR_REGION_LOCKED')
    applyConfirmedRegionState({
      version: 1,
      region: 'cn',
      confirmedAt: '2026-12-04T12:00:00.000Z',
      confirmedBy: 'login'
    })
    expect(resolveAppRegionState().source).toBe('app_env_file')
    expect(resolveAppRegionState().canSwitchInAuth).toBe(false)
  })

  it('resolveAppRegionState 在 env_override / app_env_file / 登出场景下按实时 isAccountBound 映射 accountLinked，同时保留持久化标志', () => {
    // 1. env_override（本地开发态）：持有设备凭据时 accountLinked 必须为 true，防止主界面切页反复弹出登录墙
    mockIsPackaged = false
    process.env.APP_REGION = 'cn'
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'Asia/Shanghai',
      getLocale: () => 'zh-CN'
    })
    initWorktreeEnvironment()
    expect(resolveAppRegionState({ isAccountBound: true }).source).toBe('env_override')
    expect(resolveAppRegionState({ isAccountBound: true }).accountLinked).toBe(true)
    expect(resolveAppRegionState({ isAccountBound: false }).accountLinked).toBe(false)
    delete process.env.APP_REGION

    // 2. app_env_file（单区安装包）：同样按实时 isAccountBound 返回 accountLinked
    fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'intl' }))
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'Asia/Shanghai',
      getLocale: () => 'zh-CN'
    })
    initWorktreeEnvironment()
    expect(resolveAppRegionState({ isAccountBound: true }).source).toBe('app_env_file')
    expect(resolveAppRegionState({ isAccountBound: true }).accountLinked).toBe(true)
    expect(resolveAppRegionState({ isAccountBound: false }).accountLinked).toBe(false)
    fs.unlinkSync(path.join(installRoot, 'app_env.json'))

    // 3. user_preference 已登录过但主动登出（isAccountBound=false）：accountLinked 实时降为 false，
    //    但持久化标志与锁区/历史登录标记保持 true
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'Asia/Shanghai',
      getLocale: () => 'zh-CN'
    })
    applyConfirmedRegionState({
      version: 1,
      region: 'cn',
      confirmedAt: '2026-12-04T12:00:00.000Z',
      confirmedBy: 'login',
      accountLinked: true
    })
    const loggedOutState = resolveAppRegionState({ isAccountBound: false })
    expect(loggedOutState.accountLinked).toBe(false)
    expect(loggedOutState.canSwitchInAuth).toBe(false)
    expect(loggedOutState.hasEverLoggedIn).toBe(true)
    expect(isPersistedRegionAccountLinked()).toBe(true)
  })

  it('Ticket 03: evaluateAppEnvProbeConflict 严格要求有效非 UTC/GMT/Etc 时区 + 相反归属 + 对侧网络可达', () => {
    // 1. 合法冲突：cn 包 + America/Los_Angeles + intl 可达 -> true
    expect(
      evaluateAppEnvProbeConflict('cn', {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'intl',
        rawTimeZone: 'America/Los_Angeles',
        suggestedRegion: 'intl',
        probedAt: Date.now()
      })
    ).toBe(true)

    // 1b. 反向合法冲突：intl 包 + Asia/Shanghai + cn 可达 -> true
    expect(
      evaluateAppEnvProbeConflict('intl', {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'cn',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'cn',
        probedAt: Date.now()
      })
    ).toBe(true)

    // 2. VPN 场景：cn 包 + Asia/Shanghai + 仅 intl 可达 -> false（严禁仅凭网络连通性放开）
    expect(
      evaluateAppEnvProbeConflict('cn', {
        online: true,
        cnReachable: false,
        intlReachable: true,
        timezoneRegion: 'cn',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'intl',
        probedAt: Date.now()
      })
    ).toBe(false)

    // 3. UTC / GMT / Etc/* / 空时区 -> 全部 false
    for (const tz of ['', 'UTC', 'GMT', 'Etc/UTC', 'Etc/GMT+8']) {
      expect(
        evaluateAppEnvProbeConflict('cn', {
          online: true,
          cnReachable: false,
          intlReachable: true,
          timezoneRegion: 'intl',
          rawTimeZone: tz,
          suggestedRegion: 'intl',
          probedAt: Date.now()
        })
      ).toBe(false)
    }

    // 4. 对侧网络不可达（离线/受限）-> false
    expect(
      evaluateAppEnvProbeConflict('cn', {
        online: true,
        cnReachable: true,
        intlReachable: false,
        timezoneRegion: 'intl',
        rawTimeZone: 'America/New_York',
        suggestedRegion: 'cn',
        probedAt: Date.now()
      })
    ).toBe(false)
  })

  it('Ticket 03: app_env_file 冲突放开未激活态切区、锁定已激活态，并支持单调 probeSeq 与同进程冲突锁存', () => {
    mockIsPackaged = true
    fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'cn' }))
    initWorktreeEnvironment()

    // 初始无探针结果：不放开切区
    expect(resolveAppRegionState({ activationEstablished: false })).toMatchObject({
      source: 'app_env_file',
      activeRegion: 'cn',
      hasAppEnvProbeConflict: false,
      canSwitchInAuth: false
    })

    // 新序号 seq2 先到达（冲突），旧序号 seq1 后到达（无冲突）-> seq1 必须被单调序号丢弃
    const seq1 = allocateProbeSeq()
    const seq2 = allocateProbeSeq()
    setLatestRegionProbeResult(
      {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'intl',
        rawTimeZone: 'America/Los_Angeles',
        suggestedRegion: 'intl',
        probedAt: Date.now()
      },
      seq2
    )
    setLatestRegionProbeResult(
      {
        online: true,
        cnReachable: true,
        intlReachable: false,
        timezoneRegion: 'cn',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'cn',
        probedAt: Date.now()
      },
      seq1
    )

    // 未激活态：冲突成立，放开 canSwitchInAuth，允许 setPendingAuthRegion('intl')
    const conflictState = resolveAppRegionState({ activationEstablished: false })
    expect(conflictState.hasAppEnvProbeConflict).toBe(true)
    expect(conflictState.canSwitchInAuth).toBe(true)
    expect(conflictState.suggestedRegion).toBe('intl')
    expect(setPendingAuthRegion('intl', { activationEstablished: false })).toEqual({ ok: true })

    // 已激活态：即使存在冲突也必须锁定 canSwitchInAuth=false
    const activatedState = resolveAppRegionState({ activationEstablished: true })
    expect(activatedState.canSwitchInAuth).toBe(false)

    // 已登出历史老用户（hasEverLoggedIn=true, isAccountBound=false）：即便存在冲突也必须锁定
    const loggedOutHistoryState = resolveAppRegionState({
      hasEverLoggedIn: true,
      isAccountBound: false
    })
    expect(loggedOutHistoryState.activationEstablished).toBe(true)
    expect(loggedOutHistoryState.hasAppEnvProbeConflict).toBe(false)
    expect(loggedOutHistoryState.canSwitchInAuth).toBe(false)

    // 后续新序号 seq3 断网失败：同进程冲突锁存保持 hasAppEnvProbeConflict=true 不闪烁回落
    const seq3 = allocateProbeSeq()
    setLatestRegionProbeResult(
      {
        online: false,
        cnReachable: false,
        intlReachable: false,
        timezoneRegion: 'intl',
        rawTimeZone: 'America/Los_Angeles',
        suggestedRegion: 'intl',
        probedAt: Date.now()
      },
      seq3
    )
    expect(resolveAppRegionState({ activationEstablished: false }).hasAppEnvProbeConflict).toBe(
      true
    )
    expect(resolveAppRegionState({ activationEstablished: false }).canSwitchInAuth).toBe(true)
  })

  it('Ticket 03: overrideAppEnv 严格布尔守卫、优先于 app_env.json、原子更新无损保留，且 resolveDefaultLanguageForRegion 正确映射', async () => {
    expect(resolveDefaultLanguageForRegion('intl')).toBe('en-US')
    expect(resolveDefaultLanguageForRegion('cn')).toBe('zh-CN')

    mockIsPackaged = true
    fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'cn' }))

    // 1. 字符串 "true" 严禁视作 overrideAppEnv=true，仍以 app_env.json 为准
    fs.writeFileSync(
      path.join(userDataDir, 'region.json'),
      JSON.stringify({
        version: 1,
        region: 'intl',
        confirmedAt: '2026-12-04T00:00:00.000Z',
        confirmedBy: 'login',
        overrideAppEnv: 'true'
      })
    )
    initWorktreeEnvironment()
    expect(resolveAppRegionState().source).toBe('app_env_file')
    expect(resolveAppRegionState().activeRegion).toBe('cn')

    // 2. 合法布尔 overrideAppEnv: true 压倒 app_env.json 成为 user_preference
    fs.writeFileSync(
      path.join(userDataDir, 'region.json'),
      JSON.stringify({
        version: 1,
        region: 'intl',
        confirmedAt: '2026-12-04T00:00:00.000Z',
        confirmedBy: 'login',
        overrideAppEnv: true
      })
    )
    _resetCachedInfoForTesting()
    delete process.env.WORKTREE_NAME
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'America/Los_Angeles',
      getLocale: () => 'en-US'
    })
    initWorktreeEnvironment()
    expect(resolveAppRegionState().source).toBe('user_preference')
    expect(resolveAppRegionState().activeRegion).toBe('intl')

    // 3. updateRegionPreferenceAtomic 更新 accountLinked 时无损保留 overrideAppEnv: true
    await updateRegionPreferenceAtomic(
      current => (current ? { ...current, accountLinked: true } : null),
      userDataDir
    )
    const afterUpdate = readPersistedRegionPreference(userDataDir)
    expect(afterUpdate?.overrideAppEnv).toBe(true)
    expect(afterUpdate?.accountLinked).toBe(true)
  })

  it('Ticket 05 (v1.9.1): 对侧库单向直通门控、INTL 非对称 Case 3 放宽与 suggestedRegion 收敛、唯一锁存写入者与 fail-closed', () => {
    // 1. 纯函数单向门控：仅 app_env=intl && peerDataStatus === 'present' 允许直通（即使 probe=null 或离线）
    expect(evaluateAppEnvProbeConflict('intl', null, { peerDataStatus: 'present' })).toBe(true)
    expect(
      evaluateAppEnvProbeConflict(
        'intl',
        {
          online: false,
          cnReachable: false,
          intlReachable: false,
          timezoneRegion: 'intl',
          rawTimeZone: 'UTC',
          suggestedRegion: 'intl',
          probedAt: Date.now()
        },
        { peerDataStatus: 'present' }
      )
    ).toBe(true)
    // 对照组：app_env=cn 严禁走对侧库直通
    expect(evaluateAppEnvProbeConflict('cn', null, { peerDataStatus: 'present' })).toBe(false)
    expect(
      evaluateAppEnvProbeConflict(
        'cn',
        {
          online: true,
          cnReachable: true,
          intlReachable: true,
          timezoneRegion: 'cn',
          rawTimeZone: 'Asia/Shanghai',
          suggestedRegion: 'cn',
          probedAt: Date.now()
        },
        { peerDataStatus: 'present' }
      )
    ).toBe(false)

    // 2. INTL 侧非对称放宽：Case 3（tz=cn, cnReachable=false, intlReachable=true, cnTimedOut=true）放开
    expect(
      evaluateAppEnvProbeConflict('intl', {
        online: true,
        cnReachable: false,
        intlReachable: true,
        timezoneRegion: 'cn',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'intl',
        probedAt: Date.now(),
        cnTimedOut: true,
        intlTimedOut: false
      })
    ).toBe(true)
    // 离线但 CN 超时 + 大陆时区同样放开
    expect(
      evaluateAppEnvProbeConflict('intl', {
        online: false,
        cnReachable: false,
        intlReachable: false,
        timezoneRegion: 'cn',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'cn',
        probedAt: Date.now(),
        cnTimedOut: true,
        intlTimedOut: true
      })
    ).toBe(true)
    // 对照组：港澳台纠偏为 intl 或 UTC 时区仍返回 false
    expect(
      evaluateAppEnvProbeConflict('intl', {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'intl',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'intl',
        probedAt: Date.now()
      })
    ).toBe(false)
    expect(
      evaluateAppEnvProbeConflict('intl', {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'cn',
        rawTimeZone: 'UTC',
        suggestedRegion: 'cn',
        probedAt: Date.now()
      })
    ).toBe(false)

    // 3. resolveAppRegionState() 唯一锁存写入者 + fail-closed + Case 3 对外 suggestedRegion 收敛为 'cn'
    mockIsPackaged = true
    fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'intl' }))
    _resetCachedInfoForTesting()
    delete process.env.WORKTREE_NAME
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'Asia/Shanghai',
      getLocale: () => 'zh-CN'
    })
    initWorktreeEnvironment()

    const seq1 = allocateProbeSeq()
    setLatestRegionProbeResult(
      {
        online: true,
        cnReachable: false,
        intlReachable: true,
        timezoneRegion: 'cn',
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'intl',
        probedAt: Date.now(),
        cnTimedOut: true,
        intlTimedOut: false
      },
      seq1
    )

    // 未显式传 activationEstablished 且未注册 reader 时：fail-closed 视为已激活锁定
    const failClosedState = resolveAppRegionState()
    expect(failClosedState.activationEstablished).toBe(true)
    expect(failClosedState.hasAppEnvProbeConflict).toBe(false)
    expect(failClosedState.canSwitchInAuth).toBe(false)

    // 显式未激活态：命中 Case 3 冲突，且对外 suggestedRegion 恒收敛为 'cn'
    const unactivatedState = resolveAppRegionState({ activationEstablished: false })
    expect(unactivatedState.hasAppEnvProbeConflict).toBe(true)
    expect(unactivatedState.canSwitchInAuth).toBe(true)
    expect(unactivatedState.suggestedRegion).toBe('cn')

    // 显式已激活态：恒强制关闭冲突与切区
    const activatedState = resolveAppRegionState({ activationEstablished: true })
    expect(activatedState.hasAppEnvProbeConflict).toBe(false)
    expect(activatedState.canSwitchInAuth).toBe(false)

    // 4. 对侧库 present 在 app_env=intl 未激活且无探针时同样直通并收敛 suggestedRegion='cn'
    _resetCachedInfoForTesting()
    _setRegionTestHooksForTesting({
      getResourcesDir: () => resourcesDir,
      getTimeZone: () => 'America/Los_Angeles',
      getLocale: () => 'en-US'
    })
    initWorktreeEnvironment()
    setPeerDataStatus('present')
    const peerDirectState = resolveAppRegionState({ activationEstablished: false })
    expect(peerDirectState.hasAppEnvProbeConflict).toBe(true)
    expect(peerDirectState.canSwitchInAuth).toBe(true)
    expect(peerDirectState.suggestedRegion).toBe('cn')
  })

  it('registerRegionProbeUpdatedListener：接受新探针结果时通知、快照安全、异常隔离且 _resetCachedInfoForTesting 仅清探针监听器', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const calls: string[] = []
      let unsubSelf: (() => void) | null = null

      unsubSelf = registerRegionProbeUpdatedListener(() => {
        calls.push('listener-1')
        unsubSelf?.()
      })
      registerRegionProbeUpdatedListener(() => {
        calls.push('listener-2-throws')
        throw new Error('boom')
      })
      const unsub3 = registerRegionProbeUpdatedListener(() => {
        calls.push('listener-3')
      })

      const seq1 = allocateProbeSeq()
      const seq2 = allocateProbeSeq()

      // seq2 先写入 -> 3 个监听器均应按快照顺序执行，listener-2 抛错不阻塞 listener-3
      setLatestRegionProbeResult(
        {
          online: true,
          cnReachable: true,
          intlReachable: true,
          timezoneRegion: 'cn',
          rawTimeZone: 'Asia/Shanghai',
          suggestedRegion: 'cn',
          probedAt: Date.now()
        },
        seq2
      )
      expect(calls).toEqual(['listener-1', 'listener-2-throws', 'listener-3'])
      expect(warnSpy).toHaveBeenCalledTimes(1)

      // 过期 seq1 被拒绝 -> 不得触发监听器
      calls.length = 0
      setLatestRegionProbeResult(
        {
          online: true,
          cnReachable: false,
          intlReachable: true,
          timezoneRegion: 'intl',
          rawTimeZone: 'UTC',
          suggestedRegion: 'intl',
          probedAt: Date.now()
        },
        seq1
      )
      expect(calls).toEqual([])

      // listener-1 已在首次回调中自退订；再次写入 seq3 仅触发 listener-2 和 listener-3
      const seq3 = allocateProbeSeq()
      setLatestRegionProbeResult(
        {
          online: true,
          cnReachable: true,
          intlReachable: false,
          timezoneRegion: 'cn',
          rawTimeZone: 'Asia/Shanghai',
          suggestedRegion: 'cn',
          probedAt: Date.now()
        },
        seq3
      )
      expect(calls).toEqual(['listener-2-throws', 'listener-3'])
      unsub3()
    } finally {
      warnSpy.mockRestore()
    }

    // 独立模块实例验证：_resetCachedInfoForTesting() 清空 probe 监听器，但绝不清空 activationEstablishedReader，且不污染主模块状态
    vi.resetModules()
    try {
      const isolated = await import('../worktree-env')
      const readerSpy = vi.fn(() => false)
      isolated.registerActivationEstablishedReader(readerSpy)
      const afterResetListener = vi.fn()
      isolated.registerRegionProbeUpdatedListener(afterResetListener)

      isolated._resetCachedInfoForTesting()
      const seq4 = isolated.allocateProbeSeq()
      isolated.setLatestRegionProbeResult(
        {
          online: true,
          cnReachable: true,
          intlReachable: true,
          timezoneRegion: 'cn',
          rawTimeZone: 'Asia/Shanghai',
          suggestedRegion: 'cn',
          probedAt: Date.now()
        },
        seq4
      )
      expect(afterResetListener).not.toHaveBeenCalled()
      expect(isolated.resolveAppRegionState().activationEstablished).toBe(false)
      expect(readerSpy).toHaveBeenCalled()
    } finally {
      vi.resetModules()
    }
  })
})
