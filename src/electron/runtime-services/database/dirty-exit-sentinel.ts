/**
 * Slice 3A：Desktop 脏退出双哨兵、15s 延迟异步体检、FTS 分级重建与核心损坏零 EBUSY 隔离闭环
 * （Spec §2.3 / §3.2 / §3.3 / Ticket 05）
 */
import * as fs from 'fs'
import * as path from 'path'
import { logger, LogCategory } from '@firefly/shared'
import type { OmniDbQuickCheckResponse } from '../../services/omni-client-base'
import { isCorruptSqliteError, quarantineDatabaseFiles } from './region-db-probe'

export const SESSION_ALIVE_FILENAME = '.session.alive'
export const SESSION_CHECKING_FILENAME = '.session.alive.checking'
export const CORRUPT_RELAUNCH_STATE_FILENAME = '.corrupt-relaunch-state.json'

/** 启动检测到脏退出残留后的延迟体检等待时间（Spec §2.3：15s） */
export const DIRTY_EXIT_CHECK_DELAY_MS = 15_000
/** 遇 busy_or_unavailable / Omni 不可用时的退避重试序列（Spec §2.3：30s/60s/120s，最多 3 次） */
export const QUICK_CHECK_RETRY_BACKOFFS_MS = [30_000, 60_000, 120_000] as const
/** 自动重启封顶次数（防止连续损坏重启死循环） */
export const MAX_CORRUPT_RELAUNCH_COUNT = 2
/** 自动重启计数器的滑动窗口（10 分钟） */
export const CORRUPT_RELAUNCH_WINDOW_MS = 10 * 60 * 1000
/** 确认隔离前等待 Omni 释放只读连接的超时预算（Spec §2.3：2s） */
export const QUARANTINE_RELEASE_TIMEOUT_MS = 2_000

let activeUserDataDir: string | null = null
let activeSingleInstanceLockHeld = false
let sentinelsInitializedThisSession = false
let pendingDirtyExitCheck = false
let dirtyExitDetectedThisSession = false
let inFlightQuickCheck: Promise<QuickCheckOutcome> | null = null
let inFlightConfirmQuarantine: Promise<ConfirmQuarantineResult> | null = null
let delayedCheckTimer: NodeJS.Timeout | null = null

export interface SentinelStartupResult {
  dirtyExitDetected: boolean
  wroteAlive: boolean
  reason?: 'clean' | 'alive_residual' | 'checking_residual' | 'no_single_instance_lock'
}

export function getSessionSentinelPaths(userDataDir: string): {
  alivePath: string
  checkingPath: string
} {
  return {
    alivePath: path.join(userDataDir, SESSION_ALIVE_FILENAME),
    checkingPath: path.join(userDataDir, SESSION_CHECKING_FILENAME)
  }
}

/**
 * 仅在 requestSingleInstanceLock() 成功后、打开主库前调用（Spec §2.3）：
 * - 第二实例（singleInstanceLockHeld === false）严禁写/删任何哨兵；
 * - 检测到 .session.alive 或 .session.alive.checking 任一残留时，原子切换/保留 .session.alive.checking 并写新 .session.alive；
 * - 同一进程内幂等，避免重复调用破坏残留检测结果。
 */
export function initSessionSentinelsOnStartup(
  userDataDir: string,
  options: { singleInstanceLockHeld: boolean; forceReinit?: boolean }
): SentinelStartupResult {
  if (!options.singleInstanceLockHeld) {
    return {
      dirtyExitDetected: false,
      wroteAlive: false,
      reason: 'no_single_instance_lock'
    }
  }
  if (
    sentinelsInitializedThisSession &&
    !options.forceReinit &&
    activeUserDataDir === userDataDir
  ) {
    return {
      dirtyExitDetected: pendingDirtyExitCheck,
      wroteAlive: true,
      reason: pendingDirtyExitCheck ? 'checking_residual' : 'clean'
    }
  }

  activeUserDataDir = userDataDir
  activeSingleInstanceLockHeld = true
  sentinelsInitializedThisSession = true

  fs.mkdirSync(userDataDir, { recursive: true })
  const { alivePath, checkingPath } = getSessionSentinelPaths(userDataDir)
  const hasChecking = fs.existsSync(checkingPath)
  const hasAlive = fs.existsSync(alivePath)

  let dirtyExitDetected = false
  let reason: SentinelStartupResult['reason'] = 'clean'

  if (hasChecking) {
    // 上一次体检中途再次崩溃：保留 .session.alive.checking，继续补跑异步体检
    dirtyExitDetected = true
    reason = 'checking_residual'
  } else if (hasAlive) {
    // 上一次进程非正常退出：原子切换 .session.alive -> .session.alive.checking
    dirtyExitDetected = true
    reason = 'alive_residual'
    try {
      fs.renameSync(alivePath, checkingPath)
    } catch {
      try {
        fs.copyFileSync(alivePath, checkingPath)
        fs.unlinkSync(alivePath)
      } catch (err) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          '[DirtyExitSentinel] 切换 .checking 哨兵失败:',
          err
        )
      }
    }
  }

  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })
  fs.writeFileSync(alivePath, payload, 'utf8')
  pendingDirtyExitCheck = dirtyExitDetected
  dirtyExitDetectedThisSession = dirtyExitDetected

  if (dirtyExitDetected) {
    logger.warn(
      LogCategory.DATABASE_SERVICE,
      `[DirtyExitSentinel] 检测到脏退出哨兵残留 (${reason})，已保留 .session.alive.checking 待 15s 后异步体检`
    )
  }

  return { dirtyExitDetected, wroteAlive: true, reason }
}

/**
 * 正常退出（quit-coordinator.ts）、更新器 quitAndInstall 与 session-end 同步清理双哨兵（Spec §2.3）。
 * 若当前进程未持有单实例锁，严禁删除活跃实例的哨兵文件。
 */
export function clearSessionSentinelsSync(
  userDataDir?: string,
  options?: { singleInstanceLockHeld?: boolean; preserveCheckingSentinel?: boolean }
): void {
  const lockHeld = options?.singleInstanceLockHeld ?? activeSingleInstanceLockHeld
  if (!lockHeld) return

  const targetDir = userDataDir ?? activeUserDataDir
  if (!targetDir) return

  if (delayedCheckTimer) {
    clearTimeout(delayedCheckTimer)
    delayedCheckTimer = null
  }

  const { alivePath, checkingPath } = getSessionSentinelPaths(targetDir)
  const filesToRemove = options?.preserveCheckingSentinel ? [alivePath] : [alivePath, checkingPath]

  for (const filePath of filesToRemove) {
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[DirtyExitSentinel] 清理哨兵失败: ${filePath}`,
          err
        )
      }
    }
  }

  if (options?.preserveCheckingSentinel) {
    try {
      if (!fs.existsSync(checkingPath)) {
        fs.mkdirSync(targetDir, { recursive: true })
        fs.writeFileSync(
          checkingPath,
          JSON.stringify({
            pid: process.pid,
            preservedAt: new Date().toISOString(),
            reason: 'fts_body_flush_truncated'
          }),
          'utf8'
        )
      }
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        `[DirtyExitSentinel] 保留 .session.alive.checking 失败: ${checkingPath}`,
        err
      )
    }
  }

  pendingDirtyExitCheck = false
}

export function removeCheckingSentinelSync(userDataDir?: string): void {
  const targetDir = userDataDir ?? activeUserDataDir
  if (!targetDir) return
  const { checkingPath } = getSessionSentinelPaths(targetDir)
  try {
    if (fs.existsSync(checkingPath)) {
      fs.unlinkSync(checkingPath)
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      logger.warn(LogCategory.DATABASE_SERVICE, '[DirtyExitSentinel] 清理 .checking 失败:', err)
    }
  }
  pendingDirtyExitCheck = false
}

export function hasPendingDirtyExitCheck(): boolean {
  return pendingDirtyExitCheck
}

/**
 * 会话级锁存的脏退出检测标志（仅在启动初始化时置位，不被 removeCheckingSentinelSync 清零），
 * 供 15s 延迟的冷正文 FTS 轨道 B 对账避免与同延迟 15s 异步体检产生竞态。
 */
export function wasDirtyExitDetectedThisSession(): boolean {
  return dirtyExitDetectedThisSession
}

/**
 * 跨平台规范化主库路径，用于比对 Omni quick-check 回显的 real_path（Spec §3.3）。
 */
export function normalizeCanonicalDbPath(p: string): string {
  let resolved = path.resolve(p)
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync.native
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved)
    }
  } catch {
    // 路径不存在或无权 realpath 时退回 path.resolve
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export interface AsyncDbQuickCheckDeps {
  dbPath: string
  userDataDir: string
  /** 检查 genesis_complete 是否为 '1'（可选，默认 true） */
  isGenesisComplete?: () => boolean
  /** 仅标记后台只读体检租约，绝不阻断正常 WAL 写入 */
  setIntegrityCheckRunning: (running: boolean) => void
  /** 委托 Omni 执行只读体检 */
  quickCheckDb: (dbPath: string) => Promise<OmniDbQuickCheckResponse>
  /** FTS 索引损坏时触发独立 FTS 重建（不熔断、不隔离） */
  triggerFtsBodyRebuild: (reason: string) => boolean
  /** 核心表损坏时置位写熔断标志 */
  setQuarantined: (quarantined: boolean) => void
  /** 核心表损坏时停派发 Omni taxonomy/检索请求 */
  setOmniQuarantineDispatchBlocked: (blocked: boolean) => void
  /** 释放 Omni 主库只读连接 */
  releaseTaxonomyDb: (dbPath?: string) => Promise<unknown>
  /** 暂停分析队列 */
  pauseAnalysisQueue: () => Promise<unknown> | void
  /** 通知前端弹出修复引导 */
  notifyRepairRequired: (detail?: string) => Promise<unknown> | void
  /** 可注入退避序列与 sleep 便于单测 */
  retryBackoffsMs?: readonly number[]
  sleepFn?: (ms: number) => Promise<void>
}

export interface QuickCheckOutcome {
  status: OmniDbQuickCheckResponse['status'] | 'skipped_genesis_incomplete' | 'stale_path_ignored'
  action: 'none' | 'fts_rebuilt' | 'quarantined_pending_confirm' | 'exhausted_retries'
  attempts: number
  errorDetail?: string
}

const defaultSleep = (ms: number) =>
  new Promise<void>(resolve => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })

/**
 * 统一异步主库体检入口（脏退出延迟体检、运行期反应式钩子、设置页手动深度诊断三路共用，Spec §2.3）。
 * 严禁在失败或不可用时回退为主进程同步扫描。
 */
export async function runAsyncDbQuickCheck(
  deps: AsyncDbQuickCheckDeps
): Promise<QuickCheckOutcome> {
  if (inFlightQuickCheck) {
    return inFlightQuickCheck
  }

  const task = (async (): Promise<QuickCheckOutcome> => {
    if (deps.isGenesisComplete && !deps.isGenesisComplete()) {
      logger.info(
        LogCategory.DATABASE_SERVICE,
        '[DirtyExitSentinel] genesis_complete !== 1，跳过异步体检交由创世自愈'
      )
      removeCheckingSentinelSync(deps.userDataDir)
      return { status: 'skipped_genesis_incomplete', action: 'none', attempts: 0 }
    }

    const backoffs = deps.retryBackoffsMs ?? QUICK_CHECK_RETRY_BACKOFFS_MS
    const sleep = deps.sleepFn ?? defaultSleep
    let attempts = 0

    deps.setIntegrityCheckRunning(true)
    try {
      while (true) {
        attempts += 1
        let resp: OmniDbQuickCheckResponse
        try {
          resp = await deps.quickCheckDb(deps.dbPath)
        } catch (err) {
          resp = {
            status: 'busy_or_unavailable',
            error_detail: err instanceof Error ? err.message : String(err)
          }
        }

        if (resp.status === 'ok') {
          removeCheckingSentinelSync(deps.userDataDir)
          return { status: 'ok', action: 'none', attempts }
        }

        if (resp.status === 'fts_index_corrupt') {
          // Spec §2.3：仅 FTS 索引异常 → 独立触发 FTS 重建，绝不写熔断、绝不隔离主库
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[DirtyExitSentinel] 异步体检发现 FTS 索引异常，触发 FTS 独立重建（不隔离主库）: ${resp.error_detail ?? ''}`
          )
          removeCheckingSentinelSync(deps.userDataDir)
          deps.triggerFtsBodyRebuild('fts_index_corrupt')
          return {
            status: 'fts_index_corrupt',
            action: 'fts_rebuilt',
            attempts,
            errorDetail: resp.error_detail
          }
        }

        if (resp.status === 'corrupt') {
          // Fail-closed 核验响应回显规范路径与当前活跃主库一致，防切区/多库错杀或缺失路径误隔离
          const expectedNorm = normalizeCanonicalDbPath(deps.dbPath)
          const actualNorm = resp.real_path ? normalizeCanonicalDbPath(resp.real_path) : ''
          if (!actualNorm || expectedNorm !== actualNorm) {
            logger.warn(
              LogCategory.DATABASE_SERVICE,
              `[DirtyExitSentinel] 忽略缺失或路径不匹配的 corrupt 响应: expected=${expectedNorm}, actual=${actualNorm || '<missing>'}`
            )
            removeCheckingSentinelSync(deps.userDataDir)
            return { status: 'stale_path_ignored', action: 'none', attempts }
          }

          logger.error(
            LogCategory.DATABASE_SERVICE,
            `[DirtyExitSentinel] 异步体检确认主库核心表损坏，触发写熔断与修复引导: ${resp.error_detail ?? ''}`
          )
          // ① 置位写熔断 + 停派发 Omni taxonomy/检索 + 立即释放 Omni 只读连接
          deps.setQuarantined(true)
          deps.setOmniQuarantineDispatchBlocked(true)
          try {
            await deps.releaseTaxonomyDb(deps.dbPath)
          } catch (relErr) {
            logger.warn(
              LogCategory.DATABASE_SERVICE,
              '[DirtyExitSentinel] 损坏熔断期 releaseTaxonomyDb 失败（继续引导）:',
              relErr
            )
          }
          // ② 暂停分析队列 + 通知前端修复引导
          try {
            await deps.pauseAnalysisQueue()
          } catch (pauseErr) {
            logger.warn(
              LogCategory.DATABASE_SERVICE,
              '[DirtyExitSentinel] 暂停分析队列失败:',
              pauseErr
            )
          }
          try {
            await deps.notifyRepairRequired(resp.error_detail)
          } catch (notifyErr) {
            logger.warn(
              LogCategory.DATABASE_SERVICE,
              '[DirtyExitSentinel] 通知前端修复引导失败:',
              notifyErr
            )
          }
          removeCheckingSentinelSync(deps.userDataDir)
          return {
            status: 'corrupt',
            action: 'quarantined_pending_confirm',
            attempts,
            errorDetail: resp.error_detail
          }
        }

        // busy_or_unavailable：按 30s/60s/120s 最多重试 3 次，耗尽后清理 .checking 且绝不回退主进程同步扫描
        const retryIndex = attempts - 1
        if (retryIndex >= backoffs.length) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[DirtyExitSentinel] 异步体检经 ${backoffs.length} 次退避重试仍不可用，清理 .checking 放弃本轮（不回退主线程同步扫描）: ${resp.error_detail ?? ''}`
          )
          removeCheckingSentinelSync(deps.userDataDir)
          return {
            status: 'busy_or_unavailable',
            action: 'exhausted_retries',
            attempts,
            errorDetail: resp.error_detail
          }
        }

        const waitMs = backoffs[retryIndex]
        logger.info(
          LogCategory.DATABASE_SERVICE,
          `[DirtyExitSentinel] 异步体检返回 busy_or_unavailable，${waitMs}ms 后第 ${attempts}/${backoffs.length} 次重试`
        )
        await sleep(waitMs)
      }
    } finally {
      deps.setIntegrityCheckRunning(false)
    }
  })()

  inFlightQuickCheck = task.finally(() => {
    inFlightQuickCheck = null
  })
  return inFlightQuickCheck
}

/**
 * 排期启动完成 15s 后的延迟异步体检（Spec §2.3）。
 */
export function scheduleDirtyExitQuickCheck(
  deps: AsyncDbQuickCheckDeps,
  options?: { delayMs?: number }
): NodeJS.Timeout | null {
  if (!pendingDirtyExitCheck) return null
  if (delayedCheckTimer) return delayedCheckTimer

  const delayMs = options?.delayMs ?? DIRTY_EXIT_CHECK_DELAY_MS
  delayedCheckTimer = setTimeout(() => {
    delayedCheckTimer = null
    const triggerCheck = () => {
      void runAsyncDbQuickCheck(deps).catch(err => {
        logger.warn(LogCategory.DATABASE_SERVICE, '[DirtyExitSentinel] 延迟异步体检执行异常:', err)
      })
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getSchedulerService } = require('@pro/perf/scheduler') as {
        getSchedulerService?: () => {
          runWhenIdle?: (
            id: string,
            fn: () => void,
            opts?: { priority?: 'normal' | 'startup-deferred' }
          ) => unknown
        }
      }
      const scheduler = getSchedulerService?.()
      if (typeof scheduler?.runWhenIdle === 'function') {
        scheduler.runWhenIdle('db:dirty-exit-quick-check', triggerCheck, { priority: 'normal' })
        return
      }
    } catch {
      // 测试或精简环境回退直跑
    }
    triggerCheck()
  }, delayMs)
  delayedCheckTimer.unref?.()
  return delayedCheckTimer
}

/**
 * 运行期反应式钩子：捕获主进程读写 SQLITE_CORRUPT / SQLITE_NOTADB 时立即复用同一异步体检通道核验。
 */
export function handleRuntimeSqliteCorruptionError(
  err: unknown,
  deps: AsyncDbQuickCheckDeps
): Promise<QuickCheckOutcome> | null {
  if (!isCorruptSqliteError(err)) return null
  logger.warn(
    LogCategory.DATABASE_SERVICE,
    '[DirtyExitSentinel] 运行期捕获确定性 SQLite 损坏错误，触发异步 quick-check 核验:',
    err
  )
  return runAsyncDbQuickCheck(deps)
}

export interface ConfirmQuarantineDeps {
  dbPath: string
  userDataDir: string
  /** 释放 Omni 主库只读连接（成功返回 true/非负，抛错或超时触发 stopOmniService 兜底） */
  releaseTaxonomyDb: (dbPath: string) => Promise<unknown>
  /** 当 releaseTaxonomyDb 失败或超时时，强停 Omni 进程释放文件句柄（杜绝 Windows EBUSY） */
  stopOmniService: () => Promise<unknown>
  /** 关闭主进程 better-sqlite3 连接 */
  closeDatabase: () => Promise<unknown>
  /** 可选自定义隔离函数（默认 region-db-probe.quarantineDatabaseFiles） */
  quarantineFilesFn?: (dbPath: string) => string[]
  /** 执行单飞重启 */
  relaunchApp: () => void
  /** 可注入释放超时预算（默认 2000ms） */
  releaseTimeoutMs?: number
  now?: () => number
}

export interface ConfirmQuarantineResult {
  quarantinedPaths: string[]
  stoppedOmniFallback: boolean
  relaunched: boolean
  relaunchCapped: boolean
}

function readAndBumpCorruptRelaunchCount(
  userDataDir: string,
  nowMs: number
): { count: number; capped: boolean } {
  const statePath = path.join(userDataDir, CORRUPT_RELAUNCH_STATE_FILENAME)
  let count = 0
  let windowStart = nowMs
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        count?: number
        windowStart?: number
      }
      if (
        typeof parsed.windowStart === 'number' &&
        nowMs - parsed.windowStart <= CORRUPT_RELAUNCH_WINDOW_MS
      ) {
        count = Number(parsed.count ?? 0)
        windowStart = parsed.windowStart
      }
    }
  } catch {
    // 忽略损坏的计数文件
  }

  if (count >= MAX_CORRUPT_RELAUNCH_COUNT) {
    return { count, capped: true }
  }
  const nextCount = count + 1
  try {
    fs.writeFileSync(statePath, JSON.stringify({ count: nextCount, windowStart }), 'utf8')
  } catch {
    // 忽略写入失败
  }
  return { count: nextCount, capped: false }
}

/**
 * 用户确认修复后的零 EBUSY 隔离与封顶重启闭环（Spec §2.3 / Ticket 05）：
 * 1. 先 await releaseTaxonomyDb(2s 超时)；
 * 2. 超时或失败绝不强行 renameSync，先调用 stopOmniService() 释放句柄；
 * 3. 关闭主进程数据库；
 * 4. 原子隔离 .db / -wal / -shm 三件套；
 * 5. 清理双哨兵并执行次数封顶的自动重启。
 */
export async function confirmAndQuarantineCorruptDb(
  deps: ConfirmQuarantineDeps
): Promise<ConfirmQuarantineResult> {
  if (inFlightConfirmQuarantine) {
    return inFlightConfirmQuarantine
  }
  const task = executeConfirmAndQuarantineCorruptDb(deps)
  inFlightConfirmQuarantine = task.finally(() => {
    inFlightConfirmQuarantine = null
  })
  return inFlightConfirmQuarantine
}

async function executeConfirmAndQuarantineCorruptDb(
  deps: ConfirmQuarantineDeps
): Promise<ConfirmQuarantineResult> {
  const releaseTimeoutMs = deps.releaseTimeoutMs ?? QUARANTINE_RELEASE_TIMEOUT_MS
  const now = deps.now ?? Date.now
  let releaseSucceeded = false

  try {
    let timer: NodeJS.Timeout | null = null
    const raced = await Promise.race([
      deps
        .releaseTaxonomyDb(deps.dbPath)
        .then(() => 'ok' as const)
        .catch(() => 'error' as const),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), releaseTimeoutMs)
        timer.unref?.()
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    releaseSucceeded = raced === 'ok'
  } catch {
    releaseSucceeded = false
  }

  let stoppedOmniFallback = false
  if (!releaseSucceeded) {
    logger.warn(
      LogCategory.DATABASE_SERVICE,
      '[DirtyExitSentinel] releaseTaxonomyDb 超时或失败，改走 omniService.stop() 彻底释放句柄防 EBUSY'
    )
    stoppedOmniFallback = true
    await deps.stopOmniService()
  }

  await deps.closeDatabase()

  const quarantineFn =
    deps.quarantineFilesFn ??
    ((targetPath: string) => quarantineDatabaseFiles(targetPath, 'corrupt'))
  const quarantinedPaths = quarantineFn(deps.dbPath)

  clearSessionSentinelsSync(deps.userDataDir, { singleInstanceLockHeld: true })

  const { capped } = readAndBumpCorruptRelaunchCount(deps.userDataDir, now())
  if (capped) {
    logger.error(
      LogCategory.DATABASE_SERVICE,
      `[DirtyExitSentinel] 损坏自动重启次数已达上限 (${MAX_CORRUPT_RELAUNCH_COUNT})，停止自动重启等待人工介入`
    )
    return {
      quarantinedPaths,
      stoppedOmniFallback,
      relaunched: false,
      relaunchCapped: true
    }
  }

  deps.relaunchApp()
  return {
    quarantinedPaths,
    stoppedOmniFallback,
    relaunched: true,
    relaunchCapped: false
  }
}

export function _resetDirtyExitSentinelForTesting(): void {
  activeUserDataDir = null
  activeSingleInstanceLockHeld = false
  sentinelsInitializedThisSession = false
  pendingDirtyExitCheck = false
  dirtyExitDetectedThisSession = false
  inFlightQuickCheck = null
  inFlightConfirmQuarantine = null
  if (delayedCheckTimer) {
    clearTimeout(delayedCheckTimer)
    delayedCheckTimer = null
  }
}
