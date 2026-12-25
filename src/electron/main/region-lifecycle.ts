import * as fs from 'node:fs'
import * as path from 'node:path'
import { app } from 'electron'
import type { LanguageCode } from '@firefly/types'
import { logger, LogCategory, createRegionUnresolvedError } from '@firefly/shared'
import { ConfigOrchestrator } from '../config/config-orchestrator'
import { getEditionPolicy } from '../../shared/edition'
import {
  getRegionConfirmedBy,
  getRegionSource,
  isRegionConfirmed,
  registerActivationEstablishedReader,
  requireConfirmedRegion,
  setDeferredStartupPhase,
  setMountedDbRegion,
  setRegionSwitchQuitting,
  type AppRegion
} from './worktree-env'
import {
  hasPendingDirtyExitCheck,
  initSessionSentinelsOnStartup,
  scheduleDirtyExitQuickCheck
} from '../runtime-services/database/dirty-exit-sentinel'

export type BootRegionCause = 'confirmed_cold_start' | 'first_activation'

/**
 * B7 before-quit 各步超时预算表（ms），硬性约束：sum(B7_STEP_BUDGETS_MS) < B7_WATCHDOG_TIMEOUT_MS (20_000ms)
 */
export const B7_STEP_BUDGETS_MS = {
  rendererStorageCleanup: 500,
  omniStop: 3_000,
  engineBridgeStop: 3_000,
  videoStreamShutdown: 2_500,
  fileWatcherCleanup: 1_500,
  analysisQueueDispose: 3_000,
  releaseTaxonomyDb: 2_000,
  checkpointAndCloseDb: 2_500,
  posthogAndRevoke: 1_500
} as const

export const B7_WATCHDOG_TIMEOUT_MS = 20_000

let backfillHasEverLoggedInInFlight = false

function resolveUserDataDirSafe(): string {
  try {
    return app.getPath('userData') || ''
  } catch {
    return ''
  }
}

/**
 * 本地离线授权证据同步检测（仅用于建库兜底与状态快照，严禁作为授权放行依据）
 * 严禁缓存 fs.existsSync 结果，确保首次激活或清理文件后实时反映真实磁盘状态。
 */
export function hasOfflineLicenseEvidenceSync(userDataDir?: string): boolean {
  if (getRegionConfirmedBy() === 'offline_license') {
    return true
  }
  try {
    const offlineLicense = ConfigOrchestrator.getInstance().getValue<string | null>(
      'OFFLINE_LICENSE'
    )
    if (typeof offlineLicense === 'string' && offlineLicense.trim().length > 0) {
      return true
    }
  } catch {
    // 配置尚未就绪时降级检查磁盘证据
  }
  const dir = userDataDir ?? resolveUserDataDirSafe()
  if (!dir) return false
  try {
    return fs.existsSync(path.join(dir, 'license.dat'))
  } catch {
    return false
  }
}

/**
 * 同步检测当前区域隔离主库文件是否存在（兜底存量老用户升级）
 * 严禁缓存 fs.existsSync 结果。
 */
export function hasExistingRegionalDbFileSync(userDataDir?: string): boolean {
  if (!isRegionConfirmed()) return false
  const dir = userDataDir ?? resolveUserDataDirSafe()
  if (!dir) return false
  try {
    const region = requireConfirmedRegion()
    const dbPath = path.join(dir, `firefly-ai-folder_v4_${region}.db`)
    return fs.existsSync(dbPath)
  } catch {
    return false
  }
}

/**
 * 开发态 env_override 或非真实门禁测试豁免判定（Spec v1.8 §2.1）
 */
export function isEnvOverrideOrTestSync(): boolean {
  if (getRegionSource() === 'env_override') {
    return true
  }
  return process.env.NODE_ENV === 'test' && process.env.FIREFLY_TEST_REAL_AUTH_GATE !== '1'
}

/**
 * 全渠道唯一同步激活事实判定（Spec v1.8 §2.1）：
 * 严禁顶层引入 DeviceBindService，直接通过 ConfigOrchestrator 与 fs.existsSync 完成纯同步判定，
 * 且严禁缓存动态布尔判定结果。
 */
export function isActivationEstablishedSync(userDataDir?: string): boolean {
  // 萤核千寻（search_free）为纯本地免费版，无登录/授权激活步骤，视为默认已激活
  if (!getEditionPolicy().hasCapability('account_cloud_sync')) {
    return true
  }
  const config = ConfigOrchestrator.getInstance()
  let hasEverLoggedIn = false
  let hasDeviceToken = false
  try {
    hasEverLoggedIn = config.getValue<boolean>('HAS_EVER_LOGGED_IN') === true
    hasDeviceToken = Boolean(String(config.getValue<string>('DEVICE_AUTH_TOKEN') || '').trim())
  } catch {
    // ConfigOrchestrator 未初始化时按 false 处理
  }
  if (hasEverLoggedIn || hasDeviceToken) {
    return true
  }

  const offlineEvidence = hasOfflineLicenseEvidenceSync(userDataDir)
  if (hasExistingRegionalDbFileSync(userDataDir)) {
    // 存量老用户升级命中区域主库且非离线授权时，自动回填 HAS_EVER_LOGGED_IN = true
    if (!offlineEvidence && !backfillHasEverLoggedInInFlight) {
      backfillHasEverLoggedInInFlight = true
      Promise.resolve()
        .then(() => config.updateValue('HAS_EVER_LOGGED_IN', true))
        .catch(err => {
          logger.warn(
            LogCategory.MAIN,
            '[RegionLifecycle] 存量老用户回填 HAS_EVER_LOGGED_IN 失败:',
            err
          )
        })
        .finally(() => {
          backfillHasEverLoggedInInFlight = false
        })
    }
    return true
  }

  if (offlineEvidence) {
    return true
  }

  return isEnvOverrideOrTestSync()
}

/**
 * 唯一数据库建库门控（Spec v1.8 §2.1 / Ticket 01）：
 * 严格要求 LANGUAGE_CONFIRMED === true && isRegionConfirmed() === true && isActivationEstablishedSync()。
 * 严禁缓存动态布尔或 fs.existsSync 结果，避免首次登录后读到陈旧 false 死锁。
 */
export function isDatabaseGateReady(): boolean {
  const isLanguageConfirmed =
    ConfigOrchestrator.getInstance().getValue<boolean>('LANGUAGE_CONFIRMED') === true
  return isLanguageConfirmed && isRegionConfirmed() && isActivationEstablishedSync()
}

// 模块初始化期一次性注册只读激活态读取器，供 worktree-env 零耦合判定激活状态
registerActivationEstablishedReader(() => isActivationEstablishedSync())

let bootRegionMutex: Promise<void> = Promise.resolve()

export interface PostDbReadyRefreshers {
  tray?: () => Promise<void> | void
  localMedia?: () => Promise<void> | void
  thumb?: () => Promise<void> | void
}

async function refreshServicesAfterDbReady(refreshers?: PostDbReadyRefreshers): Promise<void> {
  try {
    if (refreshers?.tray) {
      await refreshers.tray()
    } else {
      const { trayService } = await import('../runtime-services/system/tray-service')
      await trayService?.updateContextMenu()
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[RegionLifecycle] DB 就绪后刷新托盘菜单失败:', err)
  }

  try {
    if (refreshers?.localMedia) {
      await refreshers.localMedia()
    } else {
      const { localMediaProtocolService } =
        await import('../runtime-services/preview/local-media-protocol-service')
      await localMediaProtocolService?.refreshWhitelist()
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[RegionLifecycle] DB 就绪后刷新本地媒体协议白名单失败:', err)
  }

  try {
    if (refreshers?.thumb) {
      await refreshers.thumb()
    } else {
      const { thumbProtocolService } =
        await import('../runtime-services/preview/thumb-protocol-service')
      await thumbProtocolService?.refreshWhitelist()
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[RegionLifecycle] DB 就绪后刷新缩略图协议白名单失败:', err)
  }
}

/**
 * 冷启动与首次激活共用的唯一区域主库引导入口（Spec §2.3 / Ticket 02）：
 * - 入口强断言 `cause` 合法且 `requireConfirmedRegion() === region`，否则抛 ERR_REGION_UNRESOLVED；
 * - 跨 `cause` 共用单一互斥锁，防止并发重复建库；
 * - 仅在建库成功且 `Boolean(databaseService.db)` 为真后写入 `mountedDbRegion`。
 */
export async function bootRegion(
  region: AppRegion,
  options: {
    language: LanguageCode
    cause: BootRegionCause
    force?: boolean
    timeoutMs?: number
    initCoreFn?: (language: LanguageCode, force: boolean, region: AppRegion) => Promise<void>
    hasDbFn?: () => boolean
    postDbReadyRefreshers?: PostDbReadyRefreshers
  }
): Promise<void> {
  if (options.cause !== 'confirmed_cold_start' && options.cause !== 'first_activation') {
    throw createRegionUnresolvedError(`非法 bootRegion cause: ${String(options.cause)}`)
  }
  const confirmed = requireConfirmedRegion()
  if (confirmed !== region) {
    throw createRegionUnresolvedError(
      `bootRegion 区域不一致: expected=${confirmed}, actual=${region}`
    )
  }

  let taskSettlement: Promise<void> = Promise.resolve()
  const run = bootRegionMutex.then(
    () => {
      const { callerPromise, underlyingTask } = executeBootRegionUnlocked(region, options)
      taskSettlement = underlyingTask.then(
        () => undefined,
        () => undefined
      )
      return callerPromise
    },
    () => {
      const { callerPromise, underlyingTask } = executeBootRegionUnlocked(region, options)
      taskSettlement = underlyingTask.then(
        () => undefined,
        () => undefined
      )
      return callerPromise
    }
  )
  // 互斥锁必须等待底层建库任务真正落定，防止 Promise.race 超时后立刻释放锁引发并发建库窗口
  bootRegionMutex = run.then(
    () => taskSettlement,
    () => taskSettlement
  )
  return run
}

function executeBootRegionUnlocked(
  region: AppRegion,
  options: {
    language: LanguageCode
    cause: BootRegionCause
    force?: boolean
    timeoutMs?: number
    initCoreFn?: (language: LanguageCode, force: boolean, region: AppRegion) => Promise<void>
    hasDbFn?: () => boolean
    postDbReadyRefreshers?: PostDbReadyRefreshers
  }
): { callerPromise: Promise<void>; underlyingTask: Promise<void> } {
  const timeoutMs = options.timeoutMs ?? (options.cause === 'first_activation' ? 15_000 : 0)

  const underlyingTask = (async () => {
    // 再次复验已确认区域（防排队等待期间状态变更）
    const confirmed = requireConfirmedRegion()
    if (confirmed !== region) {
      throw createRegionUnresolvedError(
        `bootRegion 执行期区域不一致: expected=${confirmed}, actual=${region}`
      )
    }

    try {
      process.env.APP_REGION = region
      if (options.initCoreFn) {
        await options.initCoreFn(options.language, options.force ?? false, region)
      } else {
        const { initDatabaseCore } = await import('./initialization')
        await initDatabaseCore(options.language, options.force ?? false, region)
      }
      const hasDb = options.hasDbFn
        ? options.hasDbFn()
        : Boolean((await import('../runtime-services/database')).databaseService.db)
      if (hasDb) {
        setMountedDbRegion(region)
        // 数据库门控就绪后主动触发托盘与协议白名单非阻断刷新（单点异常仅 warn 不阻断 bootRegion 收尾）
        await refreshServicesAfterDbReady(options.postDbReadyRefreshers)
        // Spec §2.3 / Ticket 05：若本次启动检测到脏退出哨兵残留，排期 15s 后异步体检
        if (hasPendingDirtyExitCheck() && !options.initCoreFn) {
          try {
            const { databaseService } = await import('../runtime-services/database')
            const deps = databaseService.buildAsyncQuickCheckDeps()
            if (deps) {
              scheduleDirtyExitQuickCheck(deps)
            }
          } catch (err) {
            logger.warn(LogCategory.MAIN, '[RegionLifecycle] 排期脏退出异步体检失败:', err)
          }
        }
      }
    } catch (err) {
      setDeferredStartupPhase('degraded')
      throw err
    }
  })()

  if (timeoutMs > 0) {
    // 防止超时后底层任务再 reject 触发 unhandledRejection
    underlyingTask.catch(() => undefined)
    let timer: NodeJS.Timeout | null = null
    const callerPromise = Promise.race([
      underlyingTask,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const err = new Error(
            `ERR_STARTUP_DEFERRED: bootRegion 超时 (${timeoutMs}ms)`
          ) as Error & {
            code: string
          }
          err.code = 'ERR_STARTUP_DEFERRED'
          reject(err)
        }, timeoutMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    return { callerPromise, underlyingTask }
  }

  return { callerPromise: underlyingTask, underlyingTask }
}

// ── B7 跨区两阶段优雅重启状态协调器 ────────────────────────────────────────────

let relaunchScheduled = false
let userInitiatedQuit = false
let systemShutdown = false
let relaunchExecuted = false
let relaunchQuitTriggered = false
let relaunchFallbackTimer: NodeJS.Timeout | null = null

export function markUserInitiatedQuit(): void {
  userInitiatedQuit = true
  relaunchScheduled = false
  if (relaunchFallbackTimer) {
    clearTimeout(relaunchFallbackTimer)
    relaunchFallbackTimer = null
  }
}

export function markSystemShutdown(): void {
  systemShutdown = true
  relaunchScheduled = false
  if (relaunchFallbackTimer) {
    clearTimeout(relaunchFallbackTimer)
    relaunchFallbackTimer = null
  }
}

/**
 * 标记进入跨区重启等待态（阶段一响应先行时调用，并启动 500ms 兜底定时器）
 */
export function prepareRegionSwitchRelaunch(options?: {
  fallbackDelayMs?: number
  quitFn?: () => void
}): void {
  setRegionSwitchQuitting(true)
  relaunchScheduled = true
  if (relaunchFallbackTimer) {
    clearTimeout(relaunchFallbackTimer)
  }
  const delay = options?.fallbackDelayMs ?? 500
  relaunchFallbackTimer = setTimeout(() => {
    relaunchFallbackTimer = null
    scheduleRegionSwitchRelaunch(options?.quitFn)
  }, delay)
  relaunchFallbackTimer.unref?.()
}

/**
 * 单飞触发跨区重启 `app.quit()`（由 `region:acknowledgeRestart` 或 500ms 兜底定时器共同抢占）
 */
export function scheduleRegionSwitchRelaunch(quitFn: () => void = () => app.quit()): boolean {
  if (relaunchFallbackTimer) {
    clearTimeout(relaunchFallbackTimer)
    relaunchFallbackTimer = null
  }
  if (!relaunchScheduled || userInitiatedQuit || systemShutdown) {
    return false
  }
  if (relaunchQuitTriggered) {
    return false
  }
  relaunchQuitTriggered = true
  quitFn()
  return true
}

/**
 * B7 before-quit 入口仲裁：显式用户退出/系统关机优先于跨区重启
 */
export function shouldPerformRegionRelaunch(): boolean {
  if (userInitiatedQuit || systemShutdown) {
    relaunchScheduled = false
    return false
  }
  return relaunchScheduled
}

/**
 * 清洗跨区重启一次性启动参数（--squirrel* / --updated / firefly:// 深链接）
 */
export function cleanRelaunchArgs(argv: string[]): string[] {
  return argv.slice(1).filter(arg => {
    if (!arg) return false
    const lower = arg.toLowerCase()
    if (lower.startsWith('--squirrel')) return false
    if (lower === '--updated') return false
    if (lower.startsWith('firefly://')) return false
    return true
  })
}

export interface RelaunchAppLike {
  releaseSingleInstanceLock(): void
  relaunch(options?: { args?: string[]; execPath?: string }): void
  exit(exitCode?: number): void
}

/**
 * 统一单飞 relaunch 执行器（用于 B7 finally 与 20_000ms 看门狗超时强退分支）：
 * releaseSingleInstanceLock() -> relaunch({ args, execPath }) -> exit(0)
 */
export function executeSingleFlightRelaunch(deps?: {
  appLike?: RelaunchAppLike
  argv?: string[]
  appImagePath?: string
}): boolean {
  if (relaunchExecuted) {
    return false
  }
  relaunchExecuted = true
  const appLike = deps?.appLike ?? app
  const argv = deps?.argv ?? process.argv
  const appImagePath = deps?.appImagePath ?? process.env.APPIMAGE
  const cleanedArgs = cleanRelaunchArgs(argv)
  try {
    appLike.releaseSingleInstanceLock()
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      '[RegionSwitch] releaseSingleInstanceLock 异常（继续 relaunch）:',
      err
    )
  }
  appLike.relaunch({
    args: cleanedArgs,
    execPath: appImagePath || undefined
  })
  appLike.exit(0)
  return true
}

let singleInstanceLockHeld = false

export function isSingleInstanceLockHeld(): boolean {
  return singleInstanceLockHeld
}

function tryInitSessionSentinels(appLike: { getPath?: (name: 'userData') => string }): void {
  if (typeof appLike.getPath !== 'function') return
  try {
    const userDataDir = appLike.getPath('userData')
    if (userDataDir) {
      initSessionSentinelsOnStartup(userDataDir, { singleInstanceLockHeld: true })
    }
  } catch (err) {
    logger.warn(LogCategory.STARTUP, '[SingleInstance] 初始化脏退出双哨兵失败（不阻断启动）:', err)
  }
}

/**
 * 新进程单实例锁抢占重试（Spec §2.3）：
 * 跨区重启新进程若首次 requestSingleInstanceLock() 失败，按 100ms 步进最多重试 5s，
 * 吸收 Windows 句柄释放尾延迟；耗尽后输出可诊断日志。
 */
export function acquireSingleInstanceLockWithRetry(
  appLike: { requestSingleInstanceLock(): boolean; getPath?: (name: 'userData') => string } = app,
  options?: { maxWaitMs?: number; stepMs?: number; sleepSync?: (ms: number) => void }
): boolean {
  if (appLike.requestSingleInstanceLock()) {
    singleInstanceLockHeld = true
    tryInitSessionSentinels(appLike)
    return true
  }
  const maxWaitMs = options?.maxWaitMs ?? 5_000
  const stepMs = options?.stepMs ?? 100
  const sleepSync =
    options?.sleepSync ??
    ((ms: number) => {
      try {
        const sab = new SharedArrayBuffer(4)
        const view = new Int32Array(sab)
        Atomics.wait(view, 0, 0, ms)
      } catch {
        const deadline = Date.now() + ms
        while (Date.now() < deadline) {
          // fallback spin
        }
      }
    })

  let waited = 0
  let attempts = 1
  while (waited < maxWaitMs) {
    sleepSync(stepMs)
    waited += stepMs
    attempts += 1
    if (appLike.requestSingleInstanceLock()) {
      singleInstanceLockHeld = true
      tryInitSessionSentinels(appLike)
      logger.info(
        LogCategory.STARTUP,
        `[SingleInstance] 跨区重启抢锁重试成功 (attempts=${attempts}, waitedMs=${waited})`
      )
      return true
    }
  }

  logger.warn(
    LogCategory.STARTUP,
    `[SingleInstance] 单实例锁抢占重试耗尽 (attempts=${attempts}, waitedMs=${waited})，判定已有活跃实例`
  )
  return false
}

/** 渲染层跨区重启白名单存储清理前缀（绝不误删 language、welcome:* 与 UI 偏好） */
export const REGION_SWITCH_STORAGE_CLEAR_PREFIXES = ['region:', 'auth:', 'sb-'] as const

/**
 * 对给定 Web Storage 对象执行跨区白名单清理（可在单测与渲染层直接复用）
 */
export function clearRendererStorageForRegionSwitch(storage: {
  sessionStorage?: { clear(): void }
  localStorage?: {
    length: number
    key(index: number): string | null
    removeItem(key: string): void
  }
}): string[] {
  storage.sessionStorage?.clear()
  const removed: string[] = []
  const ls = storage.localStorage
  if (!ls) return removed
  const keysToRemove: string[] = []
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i)
    if (k && REGION_SWITCH_STORAGE_CLEAR_PREFIXES.some(prefix => k.startsWith(prefix))) {
      keysToRemove.push(k)
    }
  }
  for (const k of keysToRemove) {
    ls.removeItem(k)
    removed.push(k)
  }
  return removed
}

/**
 * 生成供 webContents.executeJavaScript 注入的白名单存储清理脚本
 */
export function buildRendererStorageWhitelistCleanupScript(): string {
  const prefixes = JSON.stringify(REGION_SWITCH_STORAGE_CLEAR_PREFIXES)
  return `(() => {
    try { window.sessionStorage?.clear(); } catch {}
    try {
      const prefixes = ${prefixes};
      const keys = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k && prefixes.some(p => k.startsWith(p))) keys.push(k);
      }
      for (const k of keys) window.localStorage.removeItem(k);
    } catch {}
  })();`
}

export function _resetRegionLifecycleForTesting(): void {
  bootRegionMutex = Promise.resolve()
  backfillHasEverLoggedInInFlight = false
  singleInstanceLockHeld = false
  relaunchScheduled = false
  userInitiatedQuit = false
  systemShutdown = false
  relaunchExecuted = false
  relaunchQuitTriggered = false
  if (relaunchFallbackTimer) {
    clearTimeout(relaunchFallbackTimer)
    relaunchFallbackTimer = null
  }
  setRegionSwitchQuitting(false)
}
