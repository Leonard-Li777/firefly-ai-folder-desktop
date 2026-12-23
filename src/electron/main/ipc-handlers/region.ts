/**
 * 区域路由与后置购买续跳受控 IPC 控制器（Spec v2.0 §3.3 / Ticket 03）
 *
 * 统一采用 `{ ok: true, ... } | { ok: false, code }` 单信封：
 * - `region:getState`
 * - `region:probe`
 * - `region:setPendingAuthRegion`
 * - `region:confirmAndActivate`（Promise 单飞锁 + regionPreferenceWriteLock 串行写锁 + persist-first）
 * - `region:acknowledgeRestart`（与 500ms 主进程兜底共用 scheduleRegionSwitchRelaunch 单飞守卫）
 * - `region:retryDeferredStartup`
 * - `purchase:setPendingIntent` / `purchase:resume`（内存唯一单次消费，10 分钟 TTL）
 */

import { app, BrowserWindow } from 'electron'
import type { LanguageCode } from '@firefly/types'
import { logger, LogCategory } from '@firefly/shared'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import {
  getRegionHint,
  isRegionConfirmed,
  isPersistedRegionAccountLinked,
  resolveAppRegionState,
  resolveDefaultLanguageForRegion,
  clearPendingAuthRegionInternal,
  setPendingAuthRegion,
  setRegionConfirmInProgress,
  setDeferredStartupPhase,
  setPeerDataStatus,
  isQuittingForRegionSwitch,
  getMountedDbRegion,
  getDevRegionSimulationConfig,
  getCurrentAuthAttempt,
  isCurrentAttempt,
  consumePendingDeviceToken,
  persistRegionJsonAtomic,
  registerRegionProbeUpdatedListener,
  updateRegionPreferenceAtomic,
  applyConfirmedRegionState,
  type AppRegion,
  type AppRegionState,
  type PersistedRegionPreference
} from '../worktree-env'
import {
  bootRegion,
  hasOfflineLicenseEvidenceSync,
  isActivationEstablishedSync,
  prepareRegionSwitchRelaunch,
  scheduleRegionSwitchRelaunch
} from '../region-lifecycle'
import {
  checkPeerRegionDataPresenceAsync,
  ERR_DB_PROBE_FAILED
} from '../../runtime-services/database/region-db-probe'
import {
  regionDetectionService,
  type RegionProbeResult
} from '../../runtime-services/system/region-detection-service'
import { DeviceBindService } from '../../runtime-services/system/device-bind-service'
import { initializeFullServices, getDeferredStartupPromise } from '../initialization'
import { registerSafeIpcHandler, type IpcMainLike } from './safe-ipc-handler'

export interface ConfirmAndActivatePayload {
  region: AppRegion
  confirmedBy: 'login' | 'offline_license'
  attemptId?: number
}

export type ConfirmAndActivateResponse =
  | {
      ok: true
      status: 'activated' | 'degraded' | 'switching'
      region: AppRegion
      code?: 'ERR_DB_PROBE_FAILED' | 'ERR_STARTUP_DEFERRED'
    }
  | {
      ok: false
      code:
        | 'ERR_IN_PROGRESS'
        | 'ERR_QUITTING'
        | 'ERR_REGION_LOCKED'
        | 'ERR_REGION_MISMATCH'
        | 'ERR_LANG_NOT_CONFIRMED'
        | 'ERR_AUTH_PERSIST_FAILED'
    }

export type RetryDeferredStartupResponse =
  | { ok: true }
  | {
      ok: false
      code: 'ERR_DB_PROBE_FAILED' | 'ERR_STARTUP_DEFERRED' | 'ERR_IN_PROGRESS' | 'ERR_QUITTING'
      failedStep?: string
    }

export interface PendingPurchaseIntentInput {
  action: string
  planId?: string
  sku?: string
  metadata?: Record<string, unknown>
}

export interface PendingPurchaseIntent extends PendingPurchaseIntentInput {
  createdAt: number
  expiresAt: number
}

export const PENDING_PURCHASE_INTENT_TTL_MS = 10 * 60 * 1000 // 10 分钟

export interface RegionIpcDeps {
  getUserDataDir?: () => string
  isLanguageConfirmed?: () => boolean
  getDefaultLanguage?: () => LanguageCode
  hasLocalDeviceToken?: () => boolean
  hasEverLoggedIn?: () => boolean
  markHasEverLoggedIn?: () => Promise<void>
  isActivationEstablished?: () => boolean
  hasOfflineLicenseEvidence?: () => boolean
  persistDeviceToken?: (token: string) => Promise<void>
  clearTempAuthTokens?: () => Promise<void>
  probeRegion?: (options?: { force?: boolean }) => Promise<RegionProbeResult>
  bootRegionFn?: (
    region: AppRegion,
    options: { language: LanguageCode; cause: 'first_activation' }
  ) => Promise<void>
  runFullServicesFn?: () => Promise<void>
  getInFlightDeferredPromise?: () => Promise<void> | null
  checkPeerDataFn?: (
    currentRegion: AppRegion,
    userDataDir: string
  ) => Promise<{ peerRegion: AppRegion; status: 'present' | 'absent' | 'unknown' }>
  prepareRelaunchFn?: (options?: { fallbackDelayMs?: number }) => void
  scheduleRelaunchFn?: () => boolean
  broadcastStateFn?: (state: AppRegionState) => void
  broadcastPurchaseResumeFn?: (intent: PendingPurchaseIntent) => void
  now?: () => number
}

function defaultBroadcast(channel: string, payload: unknown): number {
  let deliveredCount = 0
  try {
    BrowserWindow.getAllWindows().forEach(win => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, payload)
        deliveredCount += 1
      }
    })
  } catch (err) {
    logger.warn(LogCategory.MAIN, `[RegionIPC] 广播 ${channel} 失败:`, err)
  }
  return deliveredCount
}

export class RegionIpcController {
  private deps: RegionIpcDeps
  private confirmInFlight: Promise<ConfirmAndActivateResponse> | null = null
  private retryInFlight: Promise<RetryDeferredStartupResponse> | null = null
  private pendingClearAuthRegionAfterConfirm = false
  private pendingPurchaseIntent: PendingPurchaseIntent | null = null
  private lastBroadcastSignature: string | null = null
  private unsubscribeProbeUpdated: (() => void) | null = null

  constructor(deps: RegionIpcDeps = {}) {
    this.deps = deps
  }

  private getUserDataDir(): string {
    if (this.deps.getUserDataDir) return this.deps.getUserDataDir()
    try {
      return app.getPath('userData')
    } catch {
      return ''
    }
  }

  private isLanguageConfirmed(): boolean {
    if (this.deps.isLanguageConfirmed) return this.deps.isLanguageConfirmed()
    return ConfigOrchestrator.getInstance().getValue<boolean>('LANGUAGE_CONFIRMED') === true
  }

  private getDefaultLanguage(): LanguageCode {
    if (this.deps.getDefaultLanguage) return this.deps.getDefaultLanguage()
    return (ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
      resolveDefaultLanguageForRegion(getRegionHint())) as LanguageCode
  }

  private isAccountBound(): boolean {
    if (this.deps.hasLocalDeviceToken) return this.deps.hasLocalDeviceToken()
    return Boolean(DeviceBindService.getInstance().getDeviceToken())
  }

  private getHasEverLoggedIn(): boolean {
    if (this.deps.hasEverLoggedIn) return this.deps.hasEverLoggedIn()
    try {
      return ConfigOrchestrator.getInstance().getValue<boolean>('HAS_EVER_LOGGED_IN') === true
    } catch {
      return false
    }
  }

  private async markHasEverLoggedIn(): Promise<void> {
    if (this.deps.markHasEverLoggedIn) {
      await this.deps.markHasEverLoggedIn()
      return
    }
    const config = ConfigOrchestrator.getInstance()
    if (config.getValue<boolean>('HAS_EVER_LOGGED_IN') !== true) {
      await config.updateValue('HAS_EVER_LOGGED_IN', true)
    }
  }

  private getOfflineLicenseEvidence(): boolean {
    if (this.deps.hasOfflineLicenseEvidence) return this.deps.hasOfflineLicenseEvidence()
    return hasOfflineLicenseEvidenceSync(this.getUserDataDir())
  }

  private getActivationEstablished(
    isAccountBound: boolean,
    hasEverLoggedIn: boolean,
    offlineLicenseEvidence: boolean
  ): boolean {
    if (this.deps.isActivationEstablished) return this.deps.isActivationEstablished()
    return (
      isAccountBound ||
      hasEverLoggedIn ||
      offlineLicenseEvidence ||
      isActivationEstablishedSync(this.getUserDataDir())
    )
  }

  private buildAppRegionState(): AppRegionState {
    const isAccountBound = this.isAccountBound()
    const hasEverLoggedIn = this.getHasEverLoggedIn()
    const offlineLicenseEvidence = this.getOfflineLicenseEvidence()
    const activationEstablished = this.getActivationEstablished(
      isAccountBound,
      hasEverLoggedIn,
      offlineLicenseEvidence
    )
    return resolveAppRegionState({
      isAccountBound,
      hasEverLoggedIn,
      offlineLicenseEvidence,
      activationEstablished
    })
  }

  private async persistDeviceToken(token: string): Promise<void> {
    if (this.deps.persistDeviceToken) {
      await this.deps.persistDeviceToken(token)
      return
    }
    await DeviceBindService.getInstance().setDeviceToken(token)
  }

  private async clearTempAuthTokens(): Promise<void> {
    if (this.deps.clearTempAuthTokens) {
      await this.deps.clearTempAuthTokens()
      return
    }
    const svc = DeviceBindService.getInstance()
    await Promise.all([svc.clearBindSessionToken(), svc.clearUnseatedDeviceToken()])
  }

  public bindProbeUpdatedListener(): () => void {
    if (this.unsubscribeProbeUpdated) {
      this.unsubscribeProbeUpdated()
      this.unsubscribeProbeUpdated = null
    }
    const unsub = registerRegionProbeUpdatedListener(() => {
      this.broadcastIfChanged()
    })
    this.unsubscribeProbeUpdated = unsub
    return () => {
      if (this.unsubscribeProbeUpdated === unsub) {
        this.unsubscribeProbeUpdated = null
      }
      unsub()
    }
  }

  public dispose(): void {
    if (this.unsubscribeProbeUpdated) {
      this.unsubscribeProbeUpdated()
      this.unsubscribeProbeUpdated = null
    }
    this.lastBroadcastSignature = null
  }

  public broadcastRegionState(): AppRegionState {
    return this.broadcastState()
  }

  public broadcastIfChanged(): AppRegionState | null {
    const state = this.buildAppRegionState()
    const signature = JSON.stringify(state)
    if (signature === this.lastBroadcastSignature) {
      return null
    }
    return this.broadcastState(state, signature)
  }

  private broadcastState(
    prebuiltState?: AppRegionState,
    prebuiltSignature?: string
  ): AppRegionState {
    const state = prebuiltState ?? this.buildAppRegionState()
    const signature = prebuiltSignature ?? JSON.stringify(state)
    if (this.deps.broadcastStateFn) {
      this.deps.broadcastStateFn(state)
      this.lastBroadcastSignature = signature
    } else {
      const deliveredCount = defaultBroadcast('region:stateChanged', state)
      if (deliveredCount > 0) {
        this.lastBroadcastSignature = signature
      }
    }
    return state
  }

  private broadcastPurchaseResume(intent: PendingPurchaseIntent): void {
    if (this.deps.broadcastPurchaseResumeFn) {
      this.deps.broadcastPurchaseResumeFn(intent)
    } else {
      defaultBroadcast('purchase:resume', intent)
    }
  }

  /**
   * 冷启动对侧 V4 数据库只读探测门禁（Spec v1.9.1）：
   * - 已激活用户或非 app_env_file 场景 0ms 同步早退，零磁盘扫描；
   * - 未激活 app_env_file 场景先捕获 snapshotRegion，异步探测对侧 V4 库并在写回前二次校验
   *   source === 'app_env_file' && !activationEstablished && activeRegion === snapshotRegion，
   *   防晚归异步结果污染已激活/已切区状态。
   */
  public async probePeerDataOnColdStartIfNeeded(): Promise<void> {
    const initialState = this.buildAppRegionState()
    if (initialState.source !== 'app_env_file' || initialState.activationEstablished) {
      return
    }
    const userDataDir = this.getUserDataDir()
    if (!userDataDir) return
    const snapshotRegion = initialState.activeRegion
    const sim = !this.deps.checkPeerDataFn ? getDevRegionSimulationConfig() : null
    const checkFn =
      this.deps.checkPeerDataFn ??
      (sim?.peerDataStatus
        ? async () => {
            if (sim.peerProbeDelayMs && sim.peerProbeDelayMs > 0) {
              await new Promise<void>(resolve => setTimeout(resolve, sim.peerProbeDelayMs))
            }
            return { status: sim.peerDataStatus! }
          }
        : checkPeerRegionDataPresenceAsync)
    try {
      const res = await checkFn(snapshotRegion, userDataDir)
      const latestState = this.buildAppRegionState()
      if (
        latestState.source === 'app_env_file' &&
        !latestState.activationEstablished &&
        latestState.activeRegion === snapshotRegion
      ) {
        setPeerDataStatus(res.status)
        this.broadcastState()
      }
    } catch (err) {
      logger.warn(LogCategory.MAIN, '[RegionIPC] 冷启动对侧区域数据库探测失败:', err)
    }
  }

  private refreshPeerDataStatusAsync(activeRegion: AppRegion): void {
    const userDataDir = this.getUserDataDir()
    if (!userDataDir) return
    const sim = !this.deps.checkPeerDataFn ? getDevRegionSimulationConfig() : null
    const checkFn =
      this.deps.checkPeerDataFn ??
      (sim?.peerDataStatus
        ? async () => {
            if (sim.peerProbeDelayMs && sim.peerProbeDelayMs > 0) {
              await new Promise<void>(resolve => setTimeout(resolve, sim.peerProbeDelayMs))
            }
            return { status: sim.peerDataStatus! }
          }
        : checkPeerRegionDataPresenceAsync)
    void checkFn(activeRegion, userDataDir)
      .then(res => {
        setPeerDataStatus(res.status)
        this.broadcastState()
      })
      .catch(err => {
        logger.warn(LogCategory.MAIN, '[RegionIPC] 异步探测对侧区域数据失败，降级为 unknown:', err)
        setPeerDataStatus('unknown')
      })
  }

  /**
   * 幂等自愈：离线授权后若本地已绑定账号但 accountLinked 仍为 false，原子补写 accountLinked: true
   * 并在补写成功后单次消费未过期的 PendingPurchaseIntent 推送 purchase:resume
   */
  private async reconcileAccountLinkedIfNeeded(): Promise<void> {
    const bound = this.isAccountBound()
    const state = this.buildAppRegionState()
    if (!bound || state.confirmedBy !== 'offline_license' || isPersistedRegionAccountLinked()) {
      return
    }
    const userDataDir = this.getUserDataDir()
    if (!userDataDir) return
    const updated = await updateRegionPreferenceAtomic(current => {
      if (!current || current.accountLinked === true) return null
      return { ...current, accountLinked: true }
    }, userDataDir)
    if (updated) {
      applyConfirmedRegionState(updated)
    }
    this.consumeAndEmitPurchaseIntentIfValid()
  }

  public async getState(): Promise<{ ok: true; state: AppRegionState }> {
    await this.reconcileAccountLinkedIfNeeded()
    const state = this.buildAppRegionState()
    return { ok: true, state }
  }

  public async probe(options?: {
    force?: boolean
  }): Promise<{ ok: true; result: RegionProbeResult; state: AppRegionState }> {
    const probeFn = this.deps.probeRegion ?? (opts => regionDetectionService.probe(opts))
    const result = await probeFn(options)
    const broadcasted = this.broadcastIfChanged()
    const state = broadcasted ?? this.buildAppRegionState()
    return { ok: true, result, state }
  }

  public setPendingAuthRegion(
    region: AppRegion | null
  ): { ok: true } | { ok: false; code: 'ERR_IN_PROGRESS' | 'ERR_QUITTING' | 'ERR_REGION_LOCKED' } {
    const isAccountBound = this.isAccountBound()
    const activationEstablished = this.getActivationEstablished(
      isAccountBound,
      this.getHasEverLoggedIn(),
      this.getOfflineLicenseEvidence()
    )
    const res = setPendingAuthRegion(region, { isAccountBound, activationEstablished })
    if (!res.ok && res.code === 'ERR_IN_PROGRESS' && region === null) {
      // 卸载 cleanup 遇确认中单飞锁时登记补清，单飞释放后自动清空 pendingAuthRegion
      this.pendingClearAuthRegionAfterConfirm = true
    }
    return res
  }

  public async confirmAndActivate(
    payload: ConfirmAndActivatePayload
  ): Promise<ConfirmAndActivateResponse> {
    if (isQuittingForRegionSwitch()) {
      return { ok: false, code: 'ERR_QUITTING' }
    }
    if (this.confirmInFlight) {
      return { ok: false, code: 'ERR_IN_PROGRESS' }
    }
    if (!this.isLanguageConfirmed()) {
      return { ok: false, code: 'ERR_LANG_NOT_CONFIRMED' }
    }

    const region = payload?.region
    const confirmedBy = payload?.confirmedBy
    if (
      (region !== 'cn' && region !== 'intl') ||
      (confirmedBy !== 'login' && confirmedBy !== 'offline_license')
    ) {
      return { ok: false, code: 'ERR_REGION_MISMATCH' }
    }

    const run = this.executeConfirmAndActivate({
      region,
      confirmedBy,
      attemptId: payload.attemptId
    }).finally(() => {
      if (this.confirmInFlight === run) {
        this.confirmInFlight = null
      }
      setRegionConfirmInProgress(false)
      if (this.pendingClearAuthRegionAfterConfirm && !isQuittingForRegionSwitch()) {
        this.pendingClearAuthRegionAfterConfirm = false
        const isAccountBound = this.isAccountBound()
        const activationEstablished = this.getActivationEstablished(
          isAccountBound,
          this.getHasEverLoggedIn(),
          this.getOfflineLicenseEvidence()
        )
        setPendingAuthRegion(null, { isAccountBound, activationEstablished })
      }
    })

    setRegionConfirmInProgress(true)
    this.confirmInFlight = run
    return run
  }

  private async executeConfirmAndActivate(
    payload: ConfirmAndActivatePayload
  ): Promise<ConfirmAndActivateResponse> {
    const { region, confirmedBy, attemptId } = payload
    const nowFn = this.deps.now ?? Date.now
    const userDataDir = this.getUserDataDir()
    const currentState = this.buildAppRegionState()
    const mountedRegion = getMountedDbRegion()
    const activeAttempt = getCurrentAuthAttempt()

    // 1. 校验 AuthAttemptSnapshot 合法性与切换许可
    if (attemptId !== undefined) {
      if (!isCurrentAttempt(attemptId) || !activeAttempt) {
        return { ok: false, code: 'ERR_REGION_MISMATCH' }
      }
      if (activeAttempt.targetRegion !== region) {
        return { ok: false, code: 'ERR_REGION_MISMATCH' }
      }
    } else if (activeAttempt && activeAttempt.targetRegion !== region) {
      return { ok: false, code: 'ERR_REGION_MISMATCH' }
    }

    const isCrossRegionSwitch = mountedRegion !== null && mountedRegion !== region
    // 防 TOCTOU：存在 activeAttempt 时仅认启动期冻结的 startedWhileSwitchAllowed && targetRegion === region；
    // 离线授权路径在 confirmAndActivate 前刚落盘 license.dat 会使 activationEstablished 翻为 true，
    // 只要此前已通过 setPendingAuthRegion 打开合法冲突纠偏（activeAttempt 或 pendingAuthRegion === region），
    // 仍应按合法冲突纠偏写入 overrideAppEnv: true；无预先切区意图时才检查 !activationEstablished && hasAppEnvProbeConflict
    const hasValidConflictAttempt = Boolean(
      activeAttempt &&
      activeAttempt.startedWhileSwitchAllowed &&
      activeAttempt.targetRegion === region
    )
    const hasPendingOfflineConflictSwitch =
      confirmedBy === 'offline_license' && currentState.pendingAuthRegion === region
    const isConflictOverride =
      currentState.source === 'app_env_file' &&
      region !== currentState.activeRegion &&
      (activeAttempt
        ? hasValidConflictAttempt &&
          (!currentState.activationEstablished || confirmedBy === 'offline_license')
        : hasPendingOfflineConflictSwitch ||
          (!currentState.activationEstablished && currentState.hasAppEnvProbeConflict))
    const isLockedByEnv =
      (currentState.source === 'app_env_file' && !isConflictOverride) ||
      currentState.source === 'env_override'

    if (isLockedByEnv && region !== currentState.activeRegion) {
      return { ok: false, code: 'ERR_REGION_LOCKED' }
    }

    if (isCrossRegionSwitch) {
      const allowedBySnapshot = activeAttempt
        ? activeAttempt.startedWhileSwitchAllowed
        : currentState.canSwitchInAuth || isConflictOverride
      if (!allowedBySnapshot) {
        return { ok: false, code: 'ERR_REGION_LOCKED' }
      }
    }

    const effectiveAttemptId = attemptId ?? activeAttempt?.attemptId

    // 2. 分支 B：mountedDbRegion === region（同区幂等）
    if (mountedRegion === region) {
      const stagedToken =
        effectiveAttemptId !== undefined ? consumePendingDeviceToken(effectiveAttemptId) : null
      if (stagedToken) {
        try {
          await this.persistDeviceToken(stagedToken)
          await this.clearTempAuthTokens()
        } catch (err) {
          logger.error(LogCategory.MAIN, '[RegionIPC] 同区幂等写入暂存凭据失败:', err)
          return { ok: false, code: 'ERR_AUTH_PERSIST_FAILED' }
        }
      }
      if (confirmedBy === 'login') {
        try {
          await this.markHasEverLoggedIn()
        } catch (err) {
          logger.error(LogCategory.MAIN, '[RegionIPC] 同区幂等写入 HAS_EVER_LOGGED_IN 失败:', err)
          return { ok: false, code: 'ERR_AUTH_PERSIST_FAILED' }
        }
      }

      // 释放 pendingAuthRegion（持有确认锁期间通过内部方法清理，无需临时翻转锁标志）
      clearPendingAuthRegionInternal()

      // 离线授权后置登录补写 accountLinked: true（不改写 confirmedBy / confirmedAt）
      let accountLinkedUpgraded = false
      if (
        currentState.confirmedBy === 'offline_license' &&
        !isPersistedRegionAccountLinked() &&
        (confirmedBy === 'login' || this.isAccountBound())
      ) {
        const updated = await updateRegionPreferenceAtomic(current => {
          if (!current || current.accountLinked === true) return null
          return { ...current, accountLinked: true }
        }, userDataDir)
        if (updated) {
          applyConfirmedRegionState(updated)
          accountLinkedUpgraded = true
        }
      }

      const existingDeferred = (this.deps.getInFlightDeferredPromise ?? getDeferredStartupPromise)()
      if (currentState.startupPhase === 'running' && existingDeferred) {
        try {
          await existingDeferred
        } catch (err) {
          logger.warn(
            LogCategory.MAIN,
            '[RegionIPC] 等待在途延迟启动链异常（将按最新状态回报）:',
            err
          )
        }
      }

      const latestState = this.broadcastState()
      if (accountLinkedUpgraded) {
        this.consumeAndEmitPurchaseIntentIfValid()
      }
      if (latestState.startupPhase === 'degraded') {
        return { ok: true, status: 'degraded', region, code: 'ERR_STARTUP_DEFERRED' }
      }
      return { ok: true, status: 'activated', region }
    }

    // 3. 分支 A（首次激活 mountedDbRegion === null）与分支 C（跨区切换 mountedDbRegion !== region）
    // 均严格执行 persist-first：先原子落盘 region.json（提交点），再 await persistDeviceToken
    const stagedToken =
      effectiveAttemptId !== undefined ? consumePendingDeviceToken(effectiveAttemptId) : null

    const newPref: PersistedRegionPreference = {
      version: 1,
      region,
      confirmedAt: new Date(nowFn()).toISOString(),
      confirmedBy,
      accountLinked: confirmedBy === 'login',
      ...(isConflictOverride ? { overrideAppEnv: true } : {})
    }

    try {
      if (!isLockedByEnv) {
        await persistRegionJsonAtomic(newPref, userDataDir)
      }
    } catch (err) {
      logger.error(LogCategory.MAIN, '[RegionIPC] 原子落盘 region.json 失败:', err)
      return { ok: false, code: 'ERR_AUTH_PERSIST_FAILED' }
    }

    // 提交点之后落盘暂存设备凭据；失败时返回 ERR_AUTH_PERSIST_FAILED，不刷新内存态、不调 bootRegion、不广播、不进 relaunchScheduled
    if (stagedToken) {
      try {
        await this.persistDeviceToken(stagedToken)
        await this.clearTempAuthTokens()
      } catch (err) {
        logger.error(
          LogCategory.MAIN,
          '[RegionIPC] region.json 已提交但 DEVICE_AUTH_TOKEN 写盘失败:',
          err
        )
        return { ok: false, code: 'ERR_AUTH_PERSIST_FAILED' }
      }
    }

    // 全在线渠道必写 HAS_EVER_LOGGED_IN = true（含 app_env_file 直写与离线授权后置补登）
    if (confirmedBy === 'login') {
      try {
        await this.markHasEverLoggedIn()
      } catch (err) {
        logger.error(LogCategory.MAIN, '[RegionIPC] 首次激活写入 HAS_EVER_LOGGED_IN 失败:', err)
        return { ok: false, code: 'ERR_AUTH_PERSIST_FAILED' }
      }
    }

    applyConfirmedRegionState(newPref)

    // 清理 pendingAuthRegion（持有确认锁期间通过内部方法清理）
    clearPendingAuthRegionInternal()

    // 3a. 分支 C：跨区两阶段优雅重启（不广播 region:stateChanged，跨区重启不携带 pendingPurchaseIntent）
    if (isCrossRegionSwitch) {
      this.pendingPurchaseIntent = null
      const prepareRelaunch = this.deps.prepareRelaunchFn ?? prepareRegionSwitchRelaunch
      prepareRelaunch({ fallbackDelayMs: 500 })
      return { ok: true, status: 'switching', region }
    }

    // 3b. 分支 A：首次激活免重启
    process.env.APP_REGION = region
    setDeferredStartupPhase('running')

    const language = this.getDefaultLanguage()
    const bootFn = this.deps.bootRegionFn ?? bootRegion
    const fullServicesFn = this.deps.runFullServicesFn ?? initializeFullServices

    try {
      await bootFn(region, { language, cause: 'first_activation' })
    } catch (err: any) {
      const code: 'ERR_DB_PROBE_FAILED' | 'ERR_STARTUP_DEFERRED' =
        err?.code === ERR_DB_PROBE_FAILED ||
        String(err?.message || '').includes(ERR_DB_PROBE_FAILED)
          ? 'ERR_DB_PROBE_FAILED'
          : 'ERR_STARTUP_DEFERRED'
      setDeferredStartupPhase('degraded')
      this.broadcastState()
      logger.error(LogCategory.MAIN, `[RegionIPC] 首次激活 bootRegion 失败 (${code}):`, err)
      return { ok: true, status: 'degraded', region, code }
    }

    try {
      await fullServicesFn()
      setDeferredStartupPhase('ready')
      this.broadcastState()
      this.refreshPeerDataStatusAsync(region)
      return { ok: true, status: 'activated', region }
    } catch (err: any) {
      setDeferredStartupPhase('degraded')
      this.broadcastState()
      logger.error(LogCategory.MAIN, '[RegionIPC] 首次激活延后启动链失败，进入 degraded:', err)
      return { ok: true, status: 'degraded', region, code: 'ERR_STARTUP_DEFERRED' }
    }
  }

  public acknowledgeRestart(): { ok: true } {
    const scheduleFn = this.deps.scheduleRelaunchFn ?? scheduleRegionSwitchRelaunch
    scheduleFn()
    return { ok: true }
  }

  public async retryDeferredStartup(): Promise<RetryDeferredStartupResponse> {
    if (isQuittingForRegionSwitch()) {
      return { ok: false, code: 'ERR_QUITTING' }
    }
    if (this.retryInFlight || this.confirmInFlight) {
      return { ok: false, code: 'ERR_IN_PROGRESS' }
    }
    const state = this.buildAppRegionState()
    if (!isRegionConfirmed() || state.startupPhase !== 'degraded') {
      return { ok: true }
    }

    const run = (async (): Promise<RetryDeferredStartupResponse> => {
      const region = state.activeRegion
      const language = this.getDefaultLanguage()
      const bootFn = this.deps.bootRegionFn ?? bootRegion
      const fullServicesFn = this.deps.runFullServicesFn ?? initializeFullServices

      setDeferredStartupPhase('running')
      if (getMountedDbRegion() === null) {
        try {
          await bootFn(region, { language, cause: 'first_activation' })
        } catch (err: any) {
          const code: 'ERR_DB_PROBE_FAILED' | 'ERR_STARTUP_DEFERRED' =
            err?.code === ERR_DB_PROBE_FAILED ||
            String(err?.message || '').includes(ERR_DB_PROBE_FAILED)
              ? 'ERR_DB_PROBE_FAILED'
              : 'ERR_STARTUP_DEFERRED'
          setDeferredStartupPhase('degraded')
          this.broadcastState()
          return { ok: false, code, failedStep: 'bootRegion' }
        }
      }

      try {
        await fullServicesFn()
        setDeferredStartupPhase('ready')
        this.broadcastState()
        this.refreshPeerDataStatusAsync(region)
        return { ok: true }
      } catch (err) {
        setDeferredStartupPhase('degraded')
        this.broadcastState()
        logger.error(LogCategory.MAIN, '[RegionIPC] retryDeferredStartup 失败:', err)
        return { ok: false, code: 'ERR_STARTUP_DEFERRED', failedStep: 'initializeFullServices' }
      }
    })().finally(() => {
      if (this.retryInFlight === run) {
        this.retryInFlight = null
      }
    })

    this.retryInFlight = run
    return run
  }

  public setPendingPurchaseIntent(intent: PendingPurchaseIntentInput | null): {
    ok: true
    expiresAt?: number
  } {
    if (!intent) {
      this.pendingPurchaseIntent = null
      return { ok: true }
    }
    const now = (this.deps.now ?? Date.now)()
    const expiresAt = now + PENDING_PURCHASE_INTENT_TTL_MS
    this.pendingPurchaseIntent = {
      ...intent,
      createdAt: now,
      expiresAt
    }
    return { ok: true, expiresAt }
  }

  public getPendingPurchaseIntentSnapshot(): PendingPurchaseIntent | null {
    if (!this.pendingPurchaseIntent) return null
    const now = (this.deps.now ?? Date.now)()
    if (now >= this.pendingPurchaseIntent.expiresAt) {
      this.pendingPurchaseIntent = null
      return null
    }
    return { ...this.pendingPurchaseIntent }
  }

  public consumeAndEmitPurchaseIntentIfValid(): PendingPurchaseIntent | null {
    const snapshot = this.getPendingPurchaseIntentSnapshot()
    if (!snapshot) return null
    this.pendingPurchaseIntent = null
    this.broadcastPurchaseResume(snapshot)
    return snapshot
  }
}

export const regionIpcController = new RegionIpcController()

export function registerRegionIPCHandlers(
  controller: RegionIpcController = regionIpcController,
  targetIpcMain?: IpcMainLike
): void {
  controller.bindProbeUpdatedListener()
  registerSafeIpcHandler('region:getState', () => controller.getState(), targetIpcMain)
  registerSafeIpcHandler(
    'region:probe',
    (_event, options?: { force?: boolean }) => controller.probe(options),
    targetIpcMain
  )
  registerSafeIpcHandler(
    'region:setPendingAuthRegion',
    (_event, region: AppRegion | null) => controller.setPendingAuthRegion(region),
    targetIpcMain
  )
  registerSafeIpcHandler(
    'region:confirmAndActivate',
    (_event, payload: ConfirmAndActivatePayload) => controller.confirmAndActivate(payload),
    targetIpcMain
  )
  registerSafeIpcHandler(
    'region:acknowledgeRestart',
    () => controller.acknowledgeRestart(),
    targetIpcMain
  )
  registerSafeIpcHandler(
    'region:retryDeferredStartup',
    () => controller.retryDeferredStartup(),
    targetIpcMain
  )
  registerSafeIpcHandler(
    'purchase:setPendingIntent',
    (_event, intent: PendingPurchaseIntentInput | null) =>
      controller.setPendingPurchaseIntent(intent),
    targetIpcMain
  )
}
