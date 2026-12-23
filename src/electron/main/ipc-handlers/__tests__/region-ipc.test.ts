// @vitest-environment node

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { BrowserWindow } from 'electron'

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getAppPath: vi.fn(() => os.tmpdir()),
    isPackaged: false,
    quit: vi.fn(),
    exit: vi.fn(),
    relaunch: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    releaseSingleInstanceLock: vi.fn()
  },
  ipcMain: {
    handle: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  },
  clipboard: {
    readText: vi.fn(() => ''),
    writeText: vi.fn()
  },
  net: {
    fetch: vi.fn()
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn()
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

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: vi.fn(),
      updateValue: vi.fn().mockResolvedValue(undefined),
      onValueChange: vi.fn(() => () => {})
    })
  }
}))

vi.mock('../../initialization', () => ({
  initializeFullServices: vi.fn().mockResolvedValue(undefined),
  getDeferredStartupPromise: vi.fn(() => null)
}))

import {
  _resetCachedInfoForTesting,
  beginAuthAttempt,
  setPendingDeviceToken,
  isCurrentAttempt,
  getAuthAbortSignal,
  setMountedDbRegion,
  applyConfirmedRegionState,
  persistRegionJsonAtomic,
  readPersistedRegionPreference,
  resolveAppRegionState,
  allocateProbeSeq,
  setLatestRegionProbeResult,
  _setRegionTestHooksForTesting,
  refreshRegionResolution
} from '../../worktree-env'
import {
  _resetRegionLifecycleForTesting,
  shouldPerformRegionRelaunch,
  prepareRegionSwitchRelaunch,
  scheduleRegionSwitchRelaunch
} from '../../region-lifecycle'
import { createDbProbeFailedError } from '../../../runtime-services/database/region-db-probe'
import {
  RegionIpcController,
  PENDING_PURCHASE_INTENT_TTL_MS,
  type PendingPurchaseIntent
} from '../region'

describe('Ticket 03 · region:* IPC、凭据延迟写序、AuthAttemptSnapshot 并发与后置购买续跳', () => {
  let tmpDir: string
  let savedAppRegion: string | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    savedAppRegion = process.env.APP_REGION
    delete process.env.APP_REGION
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firefly-region-ipc-'))
    _resetCachedInfoForTesting()
    _resetRegionLifecycleForTesting()
  })

  afterEach(() => {
    if (savedAppRegion === undefined) {
      delete process.env.APP_REGION
    } else {
      process.env.APP_REGION = savedAppRegion
    }
    _resetRegionLifecycleForTesting()
    _resetCachedInfoForTesting()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  describe('AC 2 · persist-first 凭据延迟写序与 ERR_AUTH_PERSIST_FAILED', () => {
    it('先原子落盘 region.json 再 await setDeviceToken；token 写盘失败返 ERR_AUTH_PERSIST_FAILED 且不调 bootRegion、不广播、不进 relaunchScheduled', async () => {
      const callOrder: string[] = []
      const bootRegionFn = vi.fn(async () => {
        callOrder.push('bootRegion')
      })
      const runFullServicesFn = vi.fn(async () => {
        callOrder.push('fullServices')
      })
      const broadcastStateFn = vi.fn()
      const persistDeviceToken = vi.fn(async () => {
        // 断言此时 region.json 已先落盘
        const persisted = readPersistedRegionPreference(tmpDir)
        expect(persisted?.region).toBe('intl')
        callOrder.push('persistDeviceToken:fail')
        throw new Error('safeStorage write error')
      })

      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        getDefaultLanguage: () => 'en-US',
        hasLocalDeviceToken: () => false,
        persistDeviceToken,
        clearTempAuthTokens: vi.fn().mockResolvedValue(undefined),
        bootRegionFn,
        runFullServicesFn,
        broadcastStateFn
      })

      // 模拟未确认态登录成功：凭据仅暂存主进程内存槽，不提前写盘
      const attempt = beginAuthAttempt({ targetRegion: 'intl', isAccountBound: false })
      expect(setPendingDeviceToken(attempt.attemptId, 'staged-jwt-token')).toBe(true)
      expect(persistDeviceToken).not.toHaveBeenCalled()

      const res = await controller.confirmAndActivate({
        region: 'intl',
        confirmedBy: 'login',
        attemptId: attempt.attemptId
      })

      expect(res).toEqual({ ok: false, code: 'ERR_AUTH_PERSIST_FAILED' })
      expect(callOrder).toEqual(['persistDeviceToken:fail'])
      expect(bootRegionFn).not.toHaveBeenCalled()
      expect(runFullServicesFn).not.toHaveBeenCalled()
      expect(broadcastStateFn).not.toHaveBeenCalled()
      expect(shouldPerformRegionRelaunch()).toBe(false)
      // region.json 保留已提交（不可逆提交点）
      expect(readPersistedRegionPreference(tmpDir)?.region).toBe('intl')
    })

    it('未确认语言时返回 ERR_LANG_NOT_CONFIRMED 且不落盘', async () => {
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => false,
        hasLocalDeviceToken: () => false
      })
      const res = await controller.confirmAndActivate({
        region: 'cn',
        confirmedBy: 'login'
      })
      expect(res).toEqual({ ok: false, code: 'ERR_LANG_NOT_CONFIRMED' })
      expect(readPersistedRegionPreference(tmpDir)).toBeNull()
    })
  })

  describe('AC 3 · AuthAttemptSnapshot 并发与切 Tab 丢弃旧 attemptId', () => {
    it('切 Tab 后旧 attemptId 的 abortSignal 触发且 confirmAndActivate 拒绝旧 attemptId，不污染新区域会话', async () => {
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        hasLocalDeviceToken: () => false,
        persistDeviceToken: vi.fn().mockResolvedValue(undefined),
        clearTempAuthTokens: vi.fn().mockResolvedValue(undefined),
        bootRegionFn: vi.fn().mockResolvedValue(undefined),
        runFullServicesFn: vi.fn().mockResolvedValue(undefined),
        broadcastStateFn: vi.fn()
      })

      // Tab 1 (CN) 发起登录
      expect(controller.setPendingAuthRegion('cn')).toEqual({ ok: true })
      const cnAttempt = beginAuthAttempt({ targetRegion: 'cn', isAccountBound: false })
      const cnSignal = getAuthAbortSignal()
      expect(isCurrentAttempt(cnAttempt.attemptId)).toBe(true)

      // 用户切到 Tab 2 (INTL)
      expect(controller.setPendingAuthRegion('intl')).toEqual({ ok: true })
      expect(cnSignal.aborted).toBe(true)
      expect(isCurrentAttempt(cnAttempt.attemptId)).toBe(false)
      // 旧 attemptId 尝试写入 pendingDeviceToken 必须静默丢弃
      expect(setPendingDeviceToken(cnAttempt.attemptId, 'stale-cn-token')).toBe(false)

      // 旧 attemptId 回调尝试激活 CN 必须被拒绝
      const staleRes = await controller.confirmAndActivate({
        region: 'cn',
        confirmedBy: 'login',
        attemptId: cnAttempt.attemptId
      })
      expect(staleRes).toEqual({ ok: false, code: 'ERR_REGION_MISMATCH' })

      // 新 Tab (INTL) 正常激活成功
      const intlAttempt = beginAuthAttempt({ targetRegion: 'intl', isAccountBound: false })
      expect(setPendingDeviceToken(intlAttempt.attemptId, 'fresh-intl-token')).toBe(true)
      const okRes = await controller.confirmAndActivate({
        region: 'intl',
        confirmedBy: 'login',
        attemptId: intlAttempt.attemptId
      })
      expect(okRes).toEqual({ ok: true, status: 'activated', region: 'intl' })
      expect(readPersistedRegionPreference(tmpDir)?.region).toBe('intl')
    })
  })

  describe('AC 4 · 首次激活 degraded/retry、同区幂等补写 accountLinked + 购买续跳、跨区 switching', () => {
    it('首次激活 bootRegion 探库耗尽返 degraded(ERR_DB_PROBE_FAILED)，retryDeferredStartup 幂等恢复 ready', async () => {
      let bootAttempts = 0
      const bootRegionFn = vi.fn(async (region: 'cn' | 'intl') => {
        bootAttempts += 1
        if (bootAttempts === 1) {
          throw createDbProbeFailedError('BUSY')
        }
        setMountedDbRegion(region)
      })
      const runFullServicesFn = vi.fn().mockResolvedValue(undefined)
      const broadcastStateFn = vi.fn()

      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        getDefaultLanguage: () => 'zh-CN',
        hasLocalDeviceToken: () => false,
        persistDeviceToken: vi.fn().mockResolvedValue(undefined),
        clearTempAuthTokens: vi.fn().mockResolvedValue(undefined),
        bootRegionFn,
        runFullServicesFn,
        broadcastStateFn,
        checkPeerDataFn: vi.fn().mockResolvedValue({ peerRegion: 'intl', status: 'absent' })
      })

      const attempt = beginAuthAttempt({ targetRegion: 'cn', isAccountBound: false })
      const res1 = await controller.confirmAndActivate({
        region: 'cn',
        confirmedBy: 'login',
        attemptId: attempt.attemptId
      })
      expect(res1).toEqual({
        ok: true,
        status: 'degraded',
        region: 'cn',
        code: 'ERR_DB_PROBE_FAILED'
      })
      expect(resolveAppRegionState().startupPhase).toBe('degraded')

      // 重试恢复 ready
      const retryRes = await controller.retryDeferredStartup()
      expect(retryRes).toEqual({ ok: true })
      expect(resolveAppRegionState().startupPhase).toBe('ready')
      expect(runFullServicesFn).toHaveBeenCalledTimes(1)
    })

    it('首次激活延后链失败返 degraded(ERR_STARTUP_DEFERRED)', async () => {
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        getDefaultLanguage: () => 'zh-CN',
        hasLocalDeviceToken: () => false,
        bootRegionFn: vi.fn(async region => setMountedDbRegion(region)),
        runFullServicesFn: vi.fn().mockRejectedValue(new Error('omni start timeout')),
        broadcastStateFn: vi.fn()
      })

      const res = await controller.confirmAndActivate({
        region: 'cn',
        confirmedBy: 'offline_license'
      })
      expect(res).toEqual({
        ok: true,
        status: 'degraded',
        region: 'cn',
        code: 'ERR_STARTUP_DEFERRED'
      })
    })

    it('同区幂等补写 accountLinked: true（保留原 confirmedBy/confirmedAt），并单次消费 10 分钟 TTL 购买意图推送 purchase:resume', async () => {
      const originalConfirmedAt = '2026-10-01T00:00:00.000Z'
      await persistRegionJsonAtomic(
        {
          version: 1,
          region: 'cn',
          confirmedAt: originalConfirmedAt,
          confirmedBy: 'offline_license',
          accountLinked: false
        },
        tmpDir
      )
      applyConfirmedRegionState({
        version: 1,
        region: 'cn',
        confirmedAt: originalConfirmedAt,
        confirmedBy: 'offline_license',
        accountLinked: false
      })
      setMountedDbRegion('cn')

      let nowMs = 1_700_000_000_000
      const resumedIntents: PendingPurchaseIntent[] = []
      const bootRegionFn = vi.fn()
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        hasLocalDeviceToken: () => true,
        bootRegionFn,
        broadcastStateFn: vi.fn(),
        broadcastPurchaseResumeFn: intent => resumedIntents.push(intent),
        now: () => nowMs
      })

      // 登记购买意图（覆盖语义 + 10 分钟 TTL）
      controller.setPendingPurchaseIntent({ action: 'buy_firecores', sku: 'pack_1' })
      const setRes = controller.setPendingPurchaseIntent({
        action: 'upgrade_pro',
        planId: 'pro_yr'
      })
      expect(setRes.expiresAt).toBe(nowMs + PENDING_PURCHASE_INTENT_TTL_MS)

      const actRes = await controller.confirmAndActivate({
        region: 'cn',
        confirmedBy: 'login'
      })
      expect(actRes).toEqual({ ok: true, status: 'activated', region: 'cn' })
      expect(bootRegionFn).not.toHaveBeenCalled()

      // 验证 accountLinked 补写为 true 且不改写 confirmedBy / confirmedAt
      const pref = readPersistedRegionPreference(tmpDir)
      expect(pref).toEqual({
        version: 1,
        region: 'cn',
        confirmedAt: originalConfirmedAt,
        confirmedBy: 'offline_license',
        accountLinked: true
      })
      // 购买意图已被原子单次消费
      expect(resumedIntents.length).toBe(1)
      expect(resumedIntents[0].action).toBe('upgrade_pro')
      expect(controller.getPendingPurchaseIntentSnapshot()).toBeNull()
    })

    it('已通过中国大陆版登录确认区域后，即便退出登录，尝试跨区切换到 intl 也必须被锁区拒绝（ERR_REGION_LOCKED）', async () => {
      applyConfirmedRegionState({
        version: 1,
        region: 'cn',
        confirmedAt: '2026-10-01T00:00:00.000Z',
        confirmedBy: 'login',
        accountLinked: true
      })
      setMountedDbRegion('cn')

      const quitSpy = vi.fn()
      const broadcastStateFn = vi.fn()
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        hasLocalDeviceToken: () => false, // 已登出，但区域已由 login 确认锁定
        persistDeviceToken: vi.fn().mockResolvedValue(undefined),
        clearTempAuthTokens: vi.fn().mockResolvedValue(undefined),
        prepareRelaunchFn: opts =>
          prepareRegionSwitchRelaunch({
            fallbackDelayMs: opts?.fallbackDelayMs ?? 500,
            quitFn: quitSpy
          }),
        scheduleRelaunchFn: () => scheduleRegionSwitchRelaunch(quitSpy),
        broadcastStateFn
      })

      const res = await controller.confirmAndActivate({
        region: 'intl',
        confirmedBy: 'login'
      })

      expect(res).toEqual({ ok: false, code: 'ERR_REGION_LOCKED' })
      expect(broadcastStateFn).not.toHaveBeenCalled()
      expect(quitSpy).not.toHaveBeenCalled()
    })

    it('Ticket 01: bootRegion 成功但 initializeFullServices 失败时 startupDegraded=true；retryDeferredStartup 完整成功后同一提交边界原子复位 ready 且不写 HAS_EVER_LOGGED_IN', async () => {
      let hasEverLoggedIn = false
      const markHasEverLoggedIn = vi.fn(async () => {
        hasEverLoggedIn = true
      })
      const broadcasts: any[] = []
      let shouldFailFullServices = true

      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        hasLocalDeviceToken: () => true,
        hasEverLoggedIn: () => hasEverLoggedIn,
        markHasEverLoggedIn,
        isActivationEstablished: () => true,
        hasOfflineLicenseEvidence: () => false,
        persistDeviceToken: vi.fn().mockResolvedValue(undefined),
        clearTempAuthTokens: vi.fn().mockResolvedValue(undefined),
        bootRegionFn: vi.fn(async region => {
          setMountedDbRegion(region)
        }),
        runFullServicesFn: vi.fn(async () => {
          if (shouldFailFullServices) {
            throw new Error('full services init failed')
          }
        }),
        checkPeerDataFn: vi.fn().mockResolvedValue({ peerRegion: 'intl', status: 'absent' }),
        broadcastStateFn: state => broadcasts.push({ ...state })
      })

      const res = await controller.confirmAndActivate({
        region: 'cn',
        confirmedBy: 'login'
      })
      expect(res).toEqual({
        ok: true,
        status: 'degraded',
        region: 'cn',
        code: 'ERR_STARTUP_DEFERRED'
      })
      expect(markHasEverLoggedIn).toHaveBeenCalledTimes(1)

      const degradedState = (await controller.getState()).state
      expect(degradedState.mountedDbRegion).toBe('cn')
      expect(degradedState.startupPhase).toBe('degraded')
      expect(degradedState.startupDegraded).toBe(true)

      // 重试：完整服务初始化成功后，同一提交边界原子复位 startupPhase='ready' & startupDegraded=false，且不再写 HAS_EVER_LOGGED_IN
      shouldFailFullServices = false
      broadcasts.length = 0
      const retryRes = await controller.retryDeferredStartup()
      expect(retryRes).toEqual({ ok: true })
      expect(markHasEverLoggedIn).toHaveBeenCalledTimes(1)
      expect(broadcasts.length).toBeGreaterThanOrEqual(1)
      expect(broadcasts[0].startupPhase).toBe('ready')
      expect(broadcasts[0].startupDegraded).toBe(false)
    })

    it('Ticket 03: probe() 在冲突态字段变化时按 diff 广播 region:stateChanged；冲突纠偏 confirmAndActivate 写入 overrideAppEnv: true', async () => {
      const installRoot = path.join(tmpDir, 'install')
      const resourcesDir = path.join(installRoot, 'resources')
      fs.mkdirSync(resourcesDir, { recursive: true })
      fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'cn' }))

      _setRegionTestHooksForTesting({
        getResourcesDir: () => resourcesDir,
        getTimeZone: () => 'America/Los_Angeles',
        getLocale: () => 'en-US'
      })
      refreshRegionResolution(tmpDir)

      const broadcasts: any[] = []
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        hasLocalDeviceToken: () => false,
        hasEverLoggedIn: () => false,
        markHasEverLoggedIn: vi.fn().mockResolvedValue(undefined),
        isActivationEstablished: () => false,
        hasOfflineLicenseEvidence: () => false,
        persistDeviceToken: vi.fn().mockResolvedValue(undefined),
        clearTempAuthTokens: vi.fn().mockResolvedValue(undefined),
        bootRegionFn: vi.fn(async region => {
          setMountedDbRegion(region)
        }),
        runFullServicesFn: vi.fn().mockResolvedValue(undefined),
        checkPeerDataFn: vi.fn().mockResolvedValue({ peerRegion: 'cn', status: 'absent' }),
        broadcastStateFn: state => broadcasts.push({ ...state }),
        probeRegion: vi.fn(async () => {
          const seq = allocateProbeSeq()
          const result = {
            online: true,
            cnReachable: true,
            intlReachable: true,
            timezoneRegion: 'intl' as const,
            rawTimeZone: 'America/Los_Angeles',
            suggestedRegion: 'intl' as const,
            probedAt: Date.now()
          }
          setLatestRegionProbeResult(result, seq)
          return result
        })
      })

      // 1. 首次 probe 触发冲突态变更 -> 必须广播一次 region:stateChanged
      const probeRes = await controller.probe()
      expect(probeRes.ok).toBe(true)
      expect(broadcasts.length).toBe(1)
      expect(broadcasts[0].hasAppEnvProbeConflict).toBe(true)
      expect(broadcasts[0].canSwitchInAuth).toBe(true)
      expect(broadcasts[0].suggestedRegion).toBe('intl')

      // 2. 再次 probe 无状态变化 -> 不重复广播
      await controller.probe()
      expect(broadcasts.length).toBe(1)

      // 3. 发起 intl 登录并确认激活 -> persist-first 写入 overrideAppEnv: true 且晋升为 user_preference
      const setPendingRes = await controller.setPendingAuthRegion('intl')
      expect(setPendingRes).toEqual({ ok: true })
      const confirmRes = await controller.confirmAndActivate({
        region: 'intl',
        confirmedBy: 'login'
      })
      expect(confirmRes.ok).toBe(true)
      const persisted = readPersistedRegionPreference(tmpDir)
      expect(persisted?.region).toBe('intl')
      expect(persisted?.overrideAppEnv).toBe(true)
      expect(resolveAppRegionState().source).toBe('user_preference')
      expect(resolveAppRegionState().activeRegion).toBe('intl')
    })

    it('P0 #2 回归：冲突态离线授权 setPendingAuthRegion("intl") 后 license.dat 已落盘（isActivationEstablished=true），confirmAndActivate(offline_license) 仍识别为合法冲突纠偏并写入 overrideAppEnv: true', async () => {
      const installRoot = path.join(tmpDir, 'install-offline-conflict')
      const resourcesDir = path.join(installRoot, 'resources')
      fs.mkdirSync(resourcesDir, { recursive: true })
      fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'cn' }))

      _setRegionTestHooksForTesting({
        getResourcesDir: () => resourcesDir,
        getTimeZone: () => 'America/Los_Angeles',
        getLocale: () => 'en-US'
      })
      refreshRegionResolution(tmpDir)

      let activationEstablished = false
      let offlineLicenseEvidence = false
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isLanguageConfirmed: () => true,
        hasLocalDeviceToken: () => false,
        hasEverLoggedIn: () => false,
        isActivationEstablished: () => activationEstablished,
        hasOfflineLicenseEvidence: () => offlineLicenseEvidence,
        bootRegionFn: vi.fn(async region => {
          setMountedDbRegion(region)
        }),
        runFullServicesFn: vi.fn().mockResolvedValue(undefined),
        checkPeerDataFn: vi.fn().mockResolvedValue({ peerRegion: 'cn', status: 'absent' }),
        broadcastStateFn: vi.fn()
      })

      // 1. 探针发现 app_env.json=cn 与海外环境冲突
      const seq = allocateProbeSeq()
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
        seq
      )

      // 2. 激活前通过 waitPendingRegionSync 打开合法冲突纠偏 attempt
      const setPendingRes = controller.setPendingAuthRegion('intl')
      expect(setPendingRes).toEqual({ ok: true })

      // 3. 模拟 window.electronAPI.license.activate() 刚刚落盘 license.dat，导致 activationEstablished=true
      activationEstablished = true
      offlineLicenseEvidence = true

      // 4. confirmAndActivate(offline_license) 必须仍按合法冲突纠偏放行，写入 overrideAppEnv: true
      const confirmRes = await controller.confirmAndActivate({
        region: 'intl',
        confirmedBy: 'offline_license'
      })
      expect(confirmRes).toEqual({ ok: true, status: 'activated', region: 'intl' })
      const persisted = readPersistedRegionPreference(tmpDir)
      expect(persisted?.region).toBe('intl')
      expect(persisted?.confirmedBy).toBe('offline_license')
      expect(persisted?.overrideAppEnv).toBe(true)
      expect(resolveAppRegionState().source).toBe('user_preference')
      expect(resolveAppRegionState().activeRegion).toBe('intl')
    })

    it('Ticket 05 (v1.9.1): probePeerDataOnColdStartIfNeeded 已激活 0ms 早退、未激活检出对侧库广播冲突、晚归回调被二次校验拦截', async () => {
      const installRoot = path.join(tmpDir, 'install-cold-peer')
      const resourcesDir = path.join(installRoot, 'resources')
      fs.mkdirSync(resourcesDir, { recursive: true })
      fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'intl' }))

      _setRegionTestHooksForTesting({
        getResourcesDir: () => resourcesDir,
        getTimeZone: () => 'America/Los_Angeles',
        getLocale: () => 'en-US'
      })
      refreshRegionResolution(tmpDir)

      // 1. 已激活用户：0ms 同步早退，零磁盘扫描
      const activatedCheck = vi.fn()
      const activatedBroadcast = vi.fn()
      const activatedController = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isActivationEstablished: () => true,
        checkPeerDataFn: activatedCheck,
        broadcastStateFn: activatedBroadcast
      })
      await activatedController.probePeerDataOnColdStartIfNeeded()
      expect(activatedCheck).not.toHaveBeenCalled()
      expect(activatedBroadcast).not.toHaveBeenCalled()

      // 2. 未激活 app_env=intl 检出对侧库 present -> 广播 hasAppEnvProbeConflict=true, suggestedRegion='cn'
      const presentCheck = vi.fn().mockResolvedValue({ peerRegion: 'cn', status: 'present' })
      const presentBroadcast = vi.fn()
      const unactivatedController = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isActivationEstablished: () => false,
        checkPeerDataFn: presentCheck,
        broadcastStateFn: presentBroadcast
      })
      await unactivatedController.probePeerDataOnColdStartIfNeeded()
      expect(presentCheck).toHaveBeenCalledWith('intl', tmpDir)
      expect(presentBroadcast).toHaveBeenCalledTimes(1)
      const broadcastedState = presentBroadcast.mock.calls[0][0]
      expect(broadcastedState.peerDataStatus).toBe('present')
      expect(broadcastedState.hasAppEnvProbeConflict).toBe(true)
      expect(broadcastedState.canSwitchInAuth).toBe(true)
      expect(broadcastedState.suggestedRegion).toBe('cn')

      // 3. 晚归回调前用户已激活 -> 二次校验拦截，绝不广播或污染状态
      _resetCachedInfoForTesting()
      _setRegionTestHooksForTesting({
        getResourcesDir: () => resourcesDir,
        getTimeZone: () => 'America/Los_Angeles',
        getLocale: () => 'en-US'
      })
      refreshRegionResolution(tmpDir)

      let activationFlag = false
      let resolveLatePeer!: (val: {
        peerRegion: 'cn'
        status: 'present' | 'absent' | 'unknown'
      }) => void
      const lateCheck = vi.fn(
        () =>
          new Promise<{ peerRegion: 'cn'; status: 'present' | 'absent' | 'unknown' }>(resolve => {
            resolveLatePeer = resolve
          })
      )
      const lateBroadcast = vi.fn()
      const lateController = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isActivationEstablished: () => activationFlag,
        checkPeerDataFn: lateCheck,
        broadcastStateFn: lateBroadcast
      })

      const probePromise = lateController.probePeerDataOnColdStartIfNeeded()
      // 探测在途时用户已完成激活
      activationFlag = true
      resolveLatePeer({ peerRegion: 'cn', status: 'present' })
      await probePromise

      expect(lateBroadcast).not.toHaveBeenCalled()
      expect(resolveAppRegionState({ activationEstablished: true }).peerDataStatus).toBe('unknown')
    })

    it('AC-1 / AC-4: 非 IPC 路径写入探针结果即触发 region:stateChanged，重复状态去重且 dispose 后静默', async () => {
      const installRoot = path.join(tmpDir, 'install-ac1-broadcast')
      const resourcesDir = path.join(installRoot, 'resources')
      fs.mkdirSync(resourcesDir, { recursive: true })
      fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'intl' }))

      _setRegionTestHooksForTesting({
        getResourcesDir: () => resourcesDir,
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN'
      })
      refreshRegionResolution(tmpDir)

      const probeResult = {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'cn' as const,
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'cn' as const,
        probedAt: Date.now()
      }

      const broadcastSpy = vi.fn()
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isActivationEstablished: () => false,
        broadcastStateFn: broadcastSpy,
        probeRegion: vi.fn().mockResolvedValue(probeResult)
      })
      controller.bindProbeUpdatedListener()

      // 模拟 LicenseService.checkRealConnectivity() 等非 IPC 路径直接写入探针结果
      const seq1 = allocateProbeSeq()
      setLatestRegionProbeResult(probeResult, seq1)

      expect(broadcastSpy).toHaveBeenCalledTimes(1)
      expect(broadcastSpy.mock.calls[0][0].hasAppEnvProbeConflict).toBe(true)
      expect(broadcastSpy.mock.calls[0][0].canSwitchInAuth).toBe(true)
      expect(broadcastSpy.mock.calls[0][0].suggestedRegion).toBe('cn')

      // 再次写入相同状态：签名去重，不重复广播
      const seq2 = allocateProbeSeq()
      setLatestRegionProbeResult({ ...probeResult, probedAt: Date.now() + 10 }, seq2)
      expect(broadcastSpy).toHaveBeenCalledTimes(1)

      // 后续 IPC probe({ force: true }) 返回体必须携带最新 state 且不触发多余广播
      const ipcRes = await controller.probe({ force: true })
      expect(ipcRes.ok).toBe(true)
      expect(ipcRes.state?.hasAppEnvProbeConflict).toBe(true)
      expect(ipcRes.state?.canSwitchInAuth).toBe(true)
      expect(broadcastSpy).toHaveBeenCalledTimes(1)

      // dispose() 后解除监听：即便状态变化也不再广播
      controller.dispose()
      const seq3 = allocateProbeSeq()
      setLatestRegionProbeResult(
        {
          online: true,
          cnReachable: false,
          intlReachable: true,
          timezoneRegion: 'intl',
          rawTimeZone: 'America/Los_Angeles',
          suggestedRegion: 'intl',
          probedAt: Date.now() + 20
        },
        seq3
      )
      expect(broadcastSpy).toHaveBeenCalledTimes(1)
    })

    it('AC-3: 0 窗口时广播不锁死 lastBroadcastSignature，窗口就绪后缓存命中 probe() 仍补发 1 次广播', async () => {
      const installRoot = path.join(tmpDir, 'install-ac3-zero-win')
      const resourcesDir = path.join(installRoot, 'resources')
      fs.mkdirSync(resourcesDir, { recursive: true })
      fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'intl' }))

      _setRegionTestHooksForTesting({
        getResourcesDir: () => resourcesDir,
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN'
      })
      refreshRegionResolution(tmpDir)

      const probeResult = {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'cn' as const,
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'cn' as const,
        probedAt: Date.now()
      }

      const getAllWindowsMock = vi.mocked(BrowserWindow.getAllWindows)
      getAllWindowsMock.mockReturnValue([])

      // 不注入 broadcastStateFn，走真实 defaultBroadcast 统计 deliveredCount
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isActivationEstablished: () => false,
        probeRegion: vi.fn().mockResolvedValue(probeResult)
      })
      controller.bindProbeUpdatedListener()

      // 0 窗口期间写入探针结果：deliveredCount === 0，不得锁死签名
      const seq1 = allocateProbeSeq()
      setLatestRegionProbeResult(probeResult, seq1)

      // 窗口就绪后模拟 Renderer 调 region:probe()（即便命中 60s 缓存未再次触发 listener）
      const sendSpy = vi.fn()
      getAllWindowsMock.mockReturnValue([
        {
          isDestroyed: () => false,
          webContents: {
            isDestroyed: () => false,
            send: sendSpy
          }
        } as any
      ])

      const res = await controller.probe()
      expect(res.ok).toBe(true)
      expect(res.state?.hasAppEnvProbeConflict).toBe(true)
      expect(sendSpy).toHaveBeenCalledTimes(1)
      expect(sendSpy).toHaveBeenCalledWith(
        'region:stateChanged',
        expect.objectContaining({
          hasAppEnvProbeConflict: true,
          canSwitchInAuth: true,
          suggestedRegion: 'cn'
        })
      )

      // 窗口已送达 1 次后，再次相同状态 probe() 去重不再重复发
      await controller.probe()
      expect(sendSpy).toHaveBeenCalledTimes(1)

      controller.dispose()
      getAllWindowsMock.mockReturnValue([])
    })

    it('AC-6: app_env=cn 叠加大陆 VPN 双通不误判冲突，canSwitchInAuth 保持 false', async () => {
      const installRoot = path.join(tmpDir, 'install-ac6-cn-vpn')
      const resourcesDir = path.join(installRoot, 'resources')
      fs.mkdirSync(resourcesDir, { recursive: true })
      fs.writeFileSync(path.join(installRoot, 'app_env.json'), JSON.stringify({ region: 'cn' }))

      _setRegionTestHooksForTesting({
        getResourcesDir: () => resourcesDir,
        getTimeZone: () => 'Asia/Shanghai',
        getLocale: () => 'zh-CN'
      })
      refreshRegionResolution(tmpDir)

      const probeResult = {
        online: true,
        cnReachable: true,
        intlReachable: true,
        timezoneRegion: 'cn' as const,
        rawTimeZone: 'Asia/Shanghai',
        suggestedRegion: 'cn' as const,
        probedAt: Date.now()
      }

      const broadcastSpy = vi.fn()
      const controller = new RegionIpcController({
        getUserDataDir: () => tmpDir,
        isActivationEstablished: () => false,
        broadcastStateFn: broadcastSpy,
        probeRegion: vi.fn().mockResolvedValue(probeResult)
      })
      controller.bindProbeUpdatedListener()

      const seq = allocateProbeSeq()
      setLatestRegionProbeResult(probeResult, seq)

      const res = await controller.probe({ force: true })
      expect(res.ok).toBe(true)
      expect(res.state?.hasAppEnvProbeConflict).toBe(false)
      expect(res.state?.canSwitchInAuth).toBe(false)

      controller.dispose()
    })
  })
})
