import { app, BrowserWindow, shell } from 'electron'
import { subscribePowerEvent } from '../../main/power-hub'
import * as path from 'path'
import * as fs from 'fs'
import * as crypto from 'crypto'
import * as https from 'https'
import * as http from 'http'
import semver from 'semver'
import type { AppUpdater, UpdateInfo } from 'electron-updater'
import { logger, LogCategory, isTestEnvironment, isE2ETestEnvironment } from '@firefly/shared'
import { resolveAppRegion, isQuittingForRegionSwitch } from '../../main/worktree-env'
import {
  runShutdownSequence,
  runShutdownSequenceWithOverallTimeout,
  type ShutdownCapabilities
} from './shutdown-coordinator'
import { checkDiskSpace } from './file-download-service'
import {
  evaluateShellShortCircuit,
  type BundledBuildIdentity,
  type LatestJsonExtension
} from './shell-short-circuit'
import { engineHotUpdateService } from './engine-hot-update-service'
import { attachMultiSocketDownloadAccelerator } from './auto-update-multi-socket-executor'
import { getDistributionUpdatePolicy, type DistributionUpdatePolicy } from './distribution-channel'
import { getEditionPolicy } from '../../../shared/edition/index'
import type {
  DistributionChannel,
  UpdateProgress,
  UpdateStatePayload,
  UpdateStatus,
  UpdateTrack
} from '../../../shared/types/update-state'

export type { DistributionChannel, UpdateProgress, UpdateStatePayload, UpdateStatus, UpdateTrack }

export interface UpdateState extends UpdateStatePayload {}

export interface AutoUpdatePreferenceStore {
  getAutoUpdateEnabled(): boolean
  setAutoUpdateEnabled(enabled: boolean): Promise<void>
}

export type UpdateCheckOrigin = 'manual' | 'background' | 'enable-transition'

function createInMemoryPreferenceStore(initialValue = true): AutoUpdatePreferenceStore {
  let value = initialValue
  return {
    getAutoUpdateEnabled: () => value,
    setAutoUpdateEnabled: async (enabled: boolean) => {
      value = enabled
    }
  }
}

export class AutoUpdateService {
  private static instance: AutoUpdateService | null = null

  private state: UpdateState = {
    status: 'idle',
    currentVersion: '4.0.0',
    latestVersion: null,
    minVersion: null,
    isMandatory: false,
    progress: null,
    error: null,
    currentTrack: 'r2',
    downloadedFilePath: null,
    releaseNotes: null,
    releaseDate: null,
    managedByStore: false,
    distributionChannel: 'standalone',
    autoUpdateEnabled: true
  }

  private readonly updatePolicy: Readonly<DistributionUpdatePolicy>
  private preferenceStore: AutoUpdatePreferenceStore
  private autoUpdateEnabled: boolean
  private preferenceMutationChain: Promise<void> = Promise.resolve()
  private preferenceGeneration = 0

  private isInitialized = false
  private cachedAutoUpdater: AppUpdater | null = null
  private autoUpdaterPromise: Promise<AppUpdater> | null = null
  private initPromise: Promise<void> | null = null
  private hasExplicitFeedConfig = false
  private isChecking = false
  // A6 · 并发复用锁：在飞的更新检查 Promise，三路并发（5s 首检/4h 轮询/手动）复用同一任务；
  // 记录来源与代际元数据，避免旧代际 enable-transition 在探针在途被 stale guard 中止时吞掉新代际或手动检查
  private inFlightCheck: Promise<UpdateState> | null = null
  private inFlightCheckMeta: {
    manual: boolean
    origin: UpdateCheckOrigin
    intentGeneration?: number
    abortedAsStale: boolean
  } | null = null
  private pendingFollowUpCheck: {
    manual: boolean
    origin: UpdateCheckOrigin
    intentGeneration?: number
  } | null = null
  // Spec §2.1：未确认态（allowDifferentialCache: false）与确认后（true）共用首检单飞锁，防双下载/双提示
  private initialCheckPromise: Promise<UpdateState> | null = null
  private allowDifferentialCache = true
  private hasTriedFailover = false
  private isFullDownloadFallback = false
  private activeUpdateInfo: (UpdateInfo & { minVersion?: string }) | null = null
  private lastRemotePointer: Partial<LatestJsonExtension> | null = null

  private readonly R2_BASE_URL = 'https://download.iocn.cn/firefly-ai-folder'
  private readonly GITHUB_OWNER = 'Leonard-Li777'
  private readonly GITHUB_REPO = 'firefly-ai-folder-desktop'
  private readonly PROBE_TIMEOUT_MS = 5000

  /**
   * 仅在测试/E2E 环境下允许通过 FIREFLY_UPDATE_FEED_URL 指向本地回环地址（严格限定 http://127.0.0.1），
   * 用于差分更新计量服务器端到端验证；生产态一律静默忽略并回退官方 R2_BASE_URL。
   */
  private resolveLocalFeedOverride(): string | null {
    if (!isTestEnvironment() && !isE2ETestEnvironment()) {
      return null
    }
    const raw = (process.env.FIREFLY_UPDATE_FEED_URL || '').trim()
    if (!raw) {
      return null
    }
    try {
      const parsed = new URL(raw)
      const isLoopback = parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'
      if (!isLoopback) {
        logger.warn(
          LogCategory.SYSTEM,
          `[AutoUpdater] 拒绝非 127.0.0.1 本地回环的 FIREFLY_UPDATE_FEED_URL: ${raw}`
        )
        return null
      }
      return raw.replace(/\/+$/, '')
    } catch {
      return null
    }
  }

  /**
   * 测试态 Fail-Closed 校验：若测试环境显式设置了 FIREFLY_UPDATE_FEED_URL 但不合法/非 127.0.0.1，
   * 返回诊断错误码并阻断更新检查，杜绝测试进程静默回退公网官方 R2。
   */
  private getInvalidTestFeedOverrideError(): string | null {
    if (!isTestEnvironment() && !isE2ETestEnvironment()) {
      return null
    }
    const raw = (process.env.FIREFLY_UPDATE_FEED_URL || '').trim()
    if (!raw) {
      return null
    }
    if (this.resolveLocalFeedOverride()) {
      return null
    }
    return `INVALID_TEST_FEED_URL: 测试态 FIREFLY_UPDATE_FEED_URL 非法或非 http://127.0.0.1 回环地址 (${raw})`
  }

  private isAlightEdition(): boolean {
    return getEditionPolicy().isSearchFree
  }

  private resolveGithubRepo(): string {
    return this.isAlightEdition() ? 'firefly-alight' : this.GITHUB_REPO
  }

  private resolveUpdateChannel(): 'cn' | 'intl' | 'alight' {
    if (this.isAlightEdition()) {
      return (getEditionPolicy().identity.updateChannel || 'alight') as 'alight'
    }
    return resolveAppRegion()
  }

  private resolvePointerFilename(): string {
    const isStaging = process.env.FIREFLY_UPDATE_CHANNEL === 'staging'
    if (this.isAlightEdition()) {
      return isStaging ? 'alight-staging.json' : 'alight-latest.json'
    }
    return isStaging ? 'staging.json' : 'latest.json'
  }

  private resolveR2BaseUrl(): string {
    const localOverride = this.resolveLocalFeedOverride()
    if (localOverride) {
      return localOverride
    }
    if (this.isAlightEdition()) {
      return getEditionPolicy().identity.downloadOrigin.replace(/\/+$/, '')
    }
    return this.R2_BASE_URL
  }

  private pollTimer: NodeJS.Timeout | null = null
  private readonly POLL_INTERVAL_MS = 4 * 60 * 60 * 1000 // 4 小时轮询一次
  private initialDelayTimer: NodeJS.Timeout | null = null
  private resumeDelayTimer: NodeJS.Timeout | null = null
  private powerResumeUnsubscribe: (() => void) | null = null

  // P2-5：系统唤醒补检的 resume 监听句柄（用于注销）
  private resumeHandler: (() => void) | null = null

  // 停滞看门狗（工单 08 · P1）：下载长时间无字节进展时触发降级
  private stallWatchdogTimer: NodeJS.Timeout | null = null
  private readonly DOWNLOAD_STALL_TIMEOUT_MS = 120 * 1000 // 2 分钟零进展视为停滞

  // 进度推流节流（工单 09 · P1-2）：downloading 进度 300ms 节流，终态立即 flush
  private progressThrottleTimer: NodeJS.Timeout | null = null
  private readonly PROGRESS_THROTTLE_MS = 300

  /**
   * 关停前扩展点注册表（工单 07 · P0-6）。
   * 允许其它子系统（如需在退出前 flush 的服务）注册关停钩子，由
   * ShutdownCoordinator 在四步关停握手前统一执行。
   * 钩子失败不阻断（非关键扩展），但必须 logger.warn 显式上报——禁止静默降级。
   */
  private beforeQuitHooks: Array<{ name: string; fn: () => void | Promise<void> }> = []

  public constructor(
    updatePolicy: DistributionUpdatePolicy = getDistributionUpdatePolicy(),
    preferenceStore?: AutoUpdatePreferenceStore
  ) {
    this.updatePolicy = updatePolicy
    this.preferenceStore = preferenceStore ?? createInMemoryPreferenceStore(true)
    this.autoUpdateEnabled = this.readPreferenceSafely(this.preferenceStore)
    this.state.distributionChannel = this.updatePolicy.channel
    this.state.managedByStore = this.updatePolicy.managedByStore
    this.state.autoUpdateEnabled = this.updatePolicy.managedByStore ? false : this.autoUpdateEnabled

    try {
      this.state.currentVersion = app.getVersion()
    } catch {
      this.state.currentVersion = '4.0.0'
    }

    const region = resolveAppRegion()
    this.state.currentTrack = this.isAlightEdition() ? 'r2' : region === 'intl' ? 'github' : 'r2'
  }

  private readPreferenceSafely(store: AutoUpdatePreferenceStore): boolean {
    if (this.updatePolicy.managedByStore) {
      return false
    }
    try {
      const raw = store.getAutoUpdateEnabled() as unknown
      if (raw === undefined) {
        return true
      }
      if (typeof raw !== 'boolean') {
        logger.warn(
          LogCategory.SYSTEM,
          '[AutoUpdater] 读取自动更新偏好返回非布尔脏值，内存态回退 true:',
          raw
        )
        return true
      }
      return raw
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 读取自动更新偏好异常，内存态回退 true:', err)
      return true
    }
  }

  /**
   * 组合根依赖反转注入入口：注入持久化偏好适配器并同步内存态。
   * 仅在已初始化且开关值或后台调度态发生变化时协调运行态并广播，未初始化前不触发无意义广播。
   */
  public setPreferenceStore(store: AutoUpdatePreferenceStore): void {
    this.preferenceStore = store
    const prevEnabled = this.autoUpdateEnabled
    const nextEnabled = this.readPreferenceSafely(store)
    this.autoUpdateEnabled = nextEnabled
    this.state = this.normalizeState(this.state)

    const hasActiveSchedulers = Boolean(
      this.pollTimer ||
      this.initialDelayTimer ||
      this.resumeDelayTimer ||
      this.powerResumeUnsubscribe
    )
    const shouldRunSchedulers =
      !isTestEnvironment() && !this.updatePolicy.managedByStore && this.autoUpdateEnabled
    const schedulerMismatch = !isTestEnvironment() && hasActiveSchedulers !== shouldRunSchedulers

    if (this.isInitialized && (prevEnabled !== nextEnabled || schedulerMismatch)) {
      this.reconcileUpdateRuntime({ includeInitialDelayCheck: false })
      this.emitState()
    }
  }

  public static getInstance(): AutoUpdateService {
    if (!AutoUpdateService.instance) {
      AutoUpdateService.instance = new AutoUpdateService()
    }
    return AutoUpdateService.instance
  }

  public static setInstanceForTesting(instance: AutoUpdateService | null): void {
    AutoUpdateService.instance = instance
  }

  private async getAutoUpdater(): Promise<AppUpdater> {
    if (this.cachedAutoUpdater) {
      return this.cachedAutoUpdater
    }
    if (!this.autoUpdaterPromise) {
      this.autoUpdaterPromise = import('electron-updater')
        .then(mod => {
          // electron-updater 是 CJS 包：Node ESM 互操作时 cjs-module-lexer 解析不到
          // `exports.autoUpdater` 的 getter，带名导出缺失，实例只挂在 default 上。
          // 只取 mod.autoUpdater 会拿到 undefined，随后 .checkForUpdates 才炸（曾表现为
          // "Cannot read properties of undefined (reading 'checkForUpdates')"）。
          const modUnknown = mod as unknown as Record<string, unknown>
          // 先判存在再取值：ESM 命名空间代理（含测试环境 mock）对不存在的导出会直接抛错
          const named =
            'autoUpdater' in modUnknown ? (modUnknown.autoUpdater as AppUpdater) : undefined
          const fallbackOwner =
            'default' in modUnknown
              ? (modUnknown.default as { autoUpdater?: AppUpdater } | undefined)
              : undefined
          const fallback = fallbackOwner?.autoUpdater
          const resolved: AppUpdater | undefined = named ?? fallback
          if (!resolved) {
            // 显式失败而非返回 undefined 让调用方踩空：缺依赖/互操作失败必须可观测
            throw new Error(
              'electron-updater 未导出 autoUpdater（CJS/ESM 互操作失败或依赖缺失），无法执行更新检查'
            )
          }
          this.cachedAutoUpdater = resolved
          return resolved
        })
        .catch(err => {
          this.autoUpdaterPromise = null
          throw err
        })
    }
    return this.autoUpdaterPromise
  }

  /**
   * 同步方法兼容读取：生产链路均先经 getAutoUpdater() 异步加载；
   * 若尚未加载则返回 null，由调用方触发异步预热。
   */
  private getLoadedAutoUpdater(): AppUpdater | null {
    return this.cachedAutoUpdater
  }

  /**
   * 初始化自动更新监听器与配置（工单 11 · P1-17）。
   * 商店托管分发首行即短路（优先于 isTestEnvironment），零网络请求、零强更遮罩；
   * 测试环境短路仍置 isInitialized=true + logger.info，保证状态机可观测。
   */
  public initialize(): void {
    if (this.updatePolicy.managedByStore) {
      this.isInitialized = true
      this.state = this.normalizeState({
        ...this.state,
        status: 'idle',
        isMandatory: false,
        error: null
      })
      logger.info(
        LogCategory.SYSTEM,
        `[AutoUpdater] 商店托管分发 (${this.updatePolicy.channel})，已禁用应用内自动更新与双引擎热更新调度`
      )
      return
    }
    if (isTestEnvironment()) {
      // P1-17：测试环境短路——仍标记已初始化并显式上报，使测试侧能观测到状态机存在；
      // 当显式注入本地回环 FIREFLY_UPDATE_FEED_URL（如差分 E2E）时，仅绑定 updater 事件监听器以支持 IPC 驱动验证。
      this.isInitialized = true
      if (this.resolveLocalFeedOverride()) {
        this.ensureUpdaterInitialized()
        logger.info(
          LogCategory.SYSTEM,
          '[AutoUpdater] E2E 本地回环更新源模式：已绑定 updater 事件监听器（跳过后台定时轮询）'
        )
      } else {
        logger.info(
          LogCategory.SYSTEM,
          '[AutoUpdater] 测试环境短路：已标记 isInitialized=true（跳过真实初始化）'
        )
      }
      return
    }
    if (this.isInitialized) {
      return
    }
    this.isInitialized = true

    this.ensureUpdaterInitialized()

    // 执行纯本地桌面升版槽位对账（0 网络请求，无论自动更新开关真假均执行）
    // 严禁回退 '0.0.0'：build-identity.json 缺失或版本非法时由 reconcileAfterDesktopUpgrade 内部跳过并告警
    const localId = this.loadLocalBuildIdentity()
    engineHotUpdateService.reconcileAfterDesktopUpgrade({
      newDesktopVersion: this.state.currentVersion,
      bundledVersions: {
        'firefly-omni': (localId as any)?.bundledEngines?.['firefly-omni'] ?? null,
        'firefly-ai-engine': (localId as any)?.bundledEngines?.['firefly-ai-engine'] ?? null
      }
    })

    // 统一经唯一协调入口按 autoUpdateEnabled 决定是否启动后台调度与双引擎轮询
    this.reconcileUpdateRuntime({ includeInitialDelayCheck: true })
  }

  /**
   * 幂等启动全部后台自动更新调度（5s 首检、4h 轮询、系统唤醒补检、双引擎热更新轮询）
   */
  private startBackgroundSchedulers(options: { includeInitialDelayCheck: boolean }): void {
    if (this.initialDelayTimer) {
      clearTimeout(this.initialDelayTimer)
      this.initialDelayTimer = null
    }
    if (this.resumeDelayTimer) {
      clearTimeout(this.resumeDelayTimer)
      this.resumeDelayTimer = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }

    if (options.includeInitialDelayCheck) {
      // 延迟 5 秒后通过单飞 scheduleInitialCheck 触发首次更新检查，避免与最小阶段重复检查或抢占冷启动资源
      this.initialDelayTimer = setTimeout(() => {
        this.initialDelayTimer = null
        this.scheduleInitialCheck({ allowDifferentialCache: this.allowDifferentialCache }).catch(
          err => {
            logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 启动时静默检查更新失败:', err)
          }
        )
      }, 5000)
    }

    // 对称恢复双引擎独立热更新后台轮询（原生幂等）
    engineHotUpdateService.startBackgroundPolling()

    // 启动 4 小时周期性静默轮询更新 (Spec L74/L218)
    this.pollTimer = setInterval(() => {
      logger.debug(LogCategory.SYSTEM, '[AutoUpdater] 触发周期性静默更新检查 (4小时间隔)...')
      this.checkForUpdates(false, 'background').catch(err => {
        logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 周期性静默检查更新失败:', err)
      })
    }, this.POLL_INTERVAL_MS)

    // P2-5：系统从休眠/待机恢复后经 PowerEventHub 错峰 2000ms 再静默补检（防止重复订阅）
    if (!this.powerResumeUnsubscribe) {
      this.resumeHandler = () => {
        logger.debug(LogCategory.SYSTEM, '[AutoUpdater] 系统唤醒，30s 后静默补检更新 (P2-5)...')
        if (this.resumeDelayTimer) {
          clearTimeout(this.resumeDelayTimer)
          this.resumeDelayTimer = null
        }
        this.resumeDelayTimer = setTimeout(() => {
          this.resumeDelayTimer = null
          this.checkForUpdates(false, 'background').catch(err => {
            logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 唤醒后补检更新失败:', err)
          })
        }, 30 * 1000)
      }
      this.powerResumeUnsubscribe = subscribePowerEvent('resume', this.resumeHandler, {
        id: 'auto-update-service',
        resumeOffsetMs: 2000
      })
    }
  }

  /**
   * 停止全部后台自动更新调度（不强行中止已启动的本轮在途下载）
   */
  private stopBackgroundSchedulers(): void {
    if (this.initialDelayTimer) {
      clearTimeout(this.initialDelayTimer)
      this.initialDelayTimer = null
    }
    if (this.resumeDelayTimer) {
      clearTimeout(this.resumeDelayTimer)
      this.resumeDelayTimer = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.powerResumeUnsubscribe) {
      this.powerResumeUnsubscribe()
      this.powerResumeUnsubscribe = null
    }
    this.resumeHandler = null
    engineHotUpdateService.stopBackgroundPolling()
  }

  /**
   * 唯一运行态协调入口：同步 autoInstallOnAppQuit 并按策略幂等启停后台调度。
   */
  private reconcileUpdateRuntime(options?: { includeInitialDelayCheck?: boolean }): void {
    const updater = this.getLoadedAutoUpdater()
    if (updater) {
      const loopbackActive = Boolean(this.resolveLocalFeedOverride())
      updater.autoInstallOnAppQuit =
        !loopbackActive && !this.updatePolicy.managedByStore && this.autoUpdateEnabled
    }
    if (!isTestEnvironment() && this.isInitialized) {
      if (this.updatePolicy.managedByStore || !this.autoUpdateEnabled) {
        this.stopBackgroundSchedulers()
      } else {
        this.startBackgroundSchedulers({
          includeInitialDelayCheck: Boolean(options?.includeInitialDelayCheck)
        })
      }
    }
  }

  private ensureUpdaterInitialized(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.initializeUpdaterAsync().catch(err => {
        logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 异步初始化失败:', err)
      })
    }
    return this.initPromise
  }

  private async initializeUpdaterAsync(): Promise<void> {
    const updater = await this.getAutoUpdater()
    const loopbackActive = Boolean(this.resolveLocalFeedOverride())
    // 配置 electron-updater 基础选项（单点赋值：生产态随 autoUpdateEnabled 同步，回环测试态强制 false 防止退出时触发覆盖安装）
    updater.autoDownload = false // 静默发现后由状态机控制下载
    updater.autoInstallOnAppQuit =
      !loopbackActive && !this.updatePolicy.managedByStore && this.autoUpdateEnabled
    updater.disableWebInstaller = true
    ;(updater as any).disableDifferentialDownload = !this.allowDifferentialCache
    // 路线 B 硬门禁：正式客户端严禁跨通道消费预发布包；仅 Alight staging 验收态显式放行 prerelease
    updater.allowPrerelease =
      this.isAlightEdition() && process.env.FIREFLY_UPDATE_CHANNEL === 'staging'
    updater.logger = {
      info: (msg: any) => logger.debug(LogCategory.SYSTEM, `[AutoUpdater] ${msg}`),
      warn: (msg: any) => logger.warn(LogCategory.SYSTEM, `[AutoUpdater] ${msg}`),
      error: (msg: any) => logger.error(LogCategory.SYSTEM, `[AutoUpdater] ${msg}`)
    }

    attachMultiSocketDownloadAccelerator(updater)
    this.setupUpdaterListeners()
    if (!this.hasExplicitFeedConfig) {
      this.configureFeedUrl(this.state.currentTrack)
    }
  }

  /**
   * 获取当前更新状态副本（强制附加不可变分发形态与商店托管标记，商店托管时无条件豁免 isMandatory）
   */
  public getState(): UpdateState {
    return this.normalizeState(this.state)
  }

  /**
   * 统一脱敏公开状态出口：downloadedFilePath 强制置 null，供 emitState() 与 setAutoUpdateEnabled() 复用
   */
  public getPublicState(): UpdateStatePayload {
    return {
      ...this.normalizeState(this.state),
      downloadedFilePath: null
    }
  }

  private normalizeState(state: UpdateState): UpdateState {
    return {
      ...state,
      managedByStore: this.updatePolicy.managedByStore,
      distributionChannel: this.updatePolicy.channel,
      isMandatory: this.updatePolicy.managedByStore ? false : state.isMandatory,
      autoUpdateEnabled: this.updatePolicy.managedByStore ? false : this.autoUpdateEnabled
    }
  }

  private isEnableTransitionValid(intentGeneration?: number): boolean {
    if (!this.autoUpdateEnabled) {
      return false
    }
    if (intentGeneration !== undefined && intentGeneration !== this.preferenceGeneration) {
      return false
    }
    return true
  }

  /**
   * 动态切换自动更新开关（FIFO 串行锁 + 代际守卫 + 同值去重 + 锁内非阻塞派发）
   */
  public setAutoUpdateEnabled(
    enabled: boolean,
    options?: { triggerCheck?: boolean }
  ): Promise<UpdateStatePayload> {
    if (this.updatePolicy.managedByStore) {
      return Promise.resolve(this.getPublicState())
    }

    const run = async (): Promise<UpdateStatePayload> => {
      if (this.autoUpdateEnabled !== enabled) {
        await this.preferenceStore.setAutoUpdateEnabled(enabled)
        this.autoUpdateEnabled = enabled
        this.preferenceGeneration += 1
        this.state = this.normalizeState(this.state)
        this.reconcileUpdateRuntime({ includeInitialDelayCheck: false })
        this.emitState()
      }

      if (this.autoUpdateEnabled) {
        const gen = this.preferenceGeneration
        if (this.state.status === 'available') {
          void this.startDownloadForAutoTransition(gen).catch(err => {
            logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 开启自动更新后自动续传下载失败:', err)
          })
        } else if (
          options?.triggerCheck === true &&
          this.state.status !== 'downloading' &&
          this.state.status !== 'downloaded' &&
          this.state.status !== 'installing'
        ) {
          void this.checkForUpdates(false, 'enable-transition', gen).catch(err => {
            logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 开启自动更新后触发检查失败:', err)
          })
        }
      }

      return this.getPublicState()
    }

    const resultPromise = this.preferenceMutationChain.then(run)
    this.preferenceMutationChain = resultPromise.then(
      () => undefined,
      () => undefined
    )
    return resultPromise
  }

  private async startDownloadForAutoTransition(intentGeneration: number): Promise<void> {
    if (this.updatePolicy.managedByStore || !this.isEnableTransitionValid(intentGeneration)) {
      logger.debug(
        LogCategory.SYSTEM,
        `[AutoUpdater] 自动更新启用过渡下载意图已过期，跳过 (gen=${intentGeneration}, current=${this.preferenceGeneration}, enabled=${this.autoUpdateEnabled})`
      )
      return
    }
    await this.startDownload()
  }

  /**
   * 当前更新频道（AC2.1 · 工单 02）：cn | intl | alight
   */
  public getChannel(): 'cn' | 'intl' | 'alight' {
    return this.resolveUpdateChannel()
  }

  /**
   * 当前下载提供方（AC2.1 · 工单 02）：r2 | github
   */
  public getCurrentProvider(): 'r2' | 'github' {
    return this.state.currentTrack
  }

  private static readonly SAFE_FEED_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/
  private static readonly POINTER_MAX_BYTES = 64 * 1024

  /**
   * 校验 R2 单对象指针中的 feedBasePath 是否为安全相对路径（支持单段 4.0.0 与多段 candidates/4.0.0/run-123）
   */
  public static isSafeFeedBasePath(feedBasePath: unknown): feedBasePath is string {
    if (typeof feedBasePath !== 'string' || !feedBasePath) return false
    const segments = feedBasePath.split('/')
    return (
      segments.length > 0 &&
      segments.every(
        seg => seg !== '.' && seg !== '..' && AutoUpdateService.SAFE_FEED_SEGMENT_RE.test(seg)
      )
    )
  }

  /**
   * 配置下载源 Feed URL（第二参数可选，保持与既有调用及单测向后兼容）
   */
  public configureFeedUrl(track: UpdateTrack, feedBasePath?: string): void {
    this.hasExplicitFeedConfig = true
    this.state.currentTrack = track
    const channel = this.resolveUpdateChannel()
    const githubRepo = this.resolveGithubRepo()

    try {
      const updater = this.getLoadedAutoUpdater()
      if (!updater) {
        void this.getAutoUpdater()
          .then(() => this.configureFeedUrl(track, feedBasePath))
          .catch(err => {
            logger.error(LogCategory.SYSTEM, '[AutoUpdater] 延迟配置 FeedURL 失败:', err)
          })
        return
      }
      updater.allowPrerelease =
        this.isAlightEdition() && process.env.FIREFLY_UPDATE_CHANNEL === 'staging'
      if (track === 'r2') {
        const baseUrl = this.resolveR2BaseUrl()
        const targetUrl =
          feedBasePath && AutoUpdateService.isSafeFeedBasePath(feedBasePath)
            ? `${baseUrl}/${feedBasePath}`
            : baseUrl
        updater.setFeedURL({
          provider: 'generic',
          url: targetUrl,
          channel,
          // 工单 08 · P0-2：R2 generic provider 关闭多范围并行下载。
          // Electron-Builder 多范围请求在 CDN/对象存储偶发返回 416 Range Not Satisfiable，
          // 导致差分下载失败退化为全量；关闭后单范围下载稳定。
          useMultipleRangeRequest: false
        })
        logger.debug(
          LogCategory.SYSTEM,
          `[AutoUpdater] 已切换更新源至 R2: ${targetUrl} (channel=${channel})`
        )
      } else {
        updater.setFeedURL({
          provider: 'github',
          owner: this.GITHUB_OWNER,
          repo: githubRepo,
          channel
        })
        logger.debug(
          LogCategory.SYSTEM,
          `[AutoUpdater] 已切换更新源至 GitHub Releases: ${this.GITHUB_OWNER}/${githubRepo} (channel=${channel})`
        )
      }
    } catch (err: any) {
      logger.error(LogCategory.SYSTEM, `[AutoUpdater] 配置 FeedURL 失败: ${err.message}`)
    }
  }

  /**
   * 检查网络连通性探针（2500ms 硬超时）
   * 路线 B：当 track === 'r2' 时单次 GET 单对象指针（latest.json / staging.json），
   * 解析合法 feedBasePath 后即时调用 configureFeedUrl('r2', feedBasePath)，避免双倍请求并保持既有单测 Mock 兼容。
   * 返回 'alive'（域可达且指针合法）/ 'missing'（404/410 暂无可用版本）/ 'down'（不可达或指针损坏）。
   */
  public async probeEndpoint(track: UpdateTrack): Promise<'alive' | 'missing' | 'down'> {
    await this.getAutoUpdater().catch(err => {
      logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 探针预热 electron-updater 失败:', err)
    })
    const pointerFile = this.resolvePointerFilename()
    const githubRepo = this.resolveGithubRepo()
    // 附加时间戳防缓存参数，规避 CDN/边缘节点忽略 Cache-Control 返回陈旧指针（如 staging.json 滞留旧版本）
    const probeUrl =
      track === 'r2'
        ? `${this.resolveR2BaseUrl()}/${pointerFile}?t=${Date.now()}`
        : `https://github.com/${this.GITHUB_OWNER}/${githubRepo}/releases`

    return new Promise<'alive' | 'missing' | 'down'>(resolve => {
      let isResolved = false
      const client = probeUrl.startsWith('https') ? https : http

      const finish = (result: 'alive' | 'missing' | 'down') => {
        if (isResolved) return
        isResolved = true
        clearTimeout(timer)
        resolve(result)
      }

      const timer = setTimeout(() => {
        logger.warn(
          LogCategory.SYSTEM,
          `[AutoUpdater] 探针超时 (${this.PROBE_TIMEOUT_MS}ms): ${probeUrl}`
        )
        finish('down')
      }, this.PROBE_TIMEOUT_MS)

      try {
        const req = client.request(
          probeUrl,
          {
            method: track === 'r2' ? 'GET' : 'HEAD',
            timeout: this.PROBE_TIMEOUT_MS,
            headers: track === 'r2' ? { 'Cache-Control': 'no-cache' } : undefined
          },
          res => {
            const statusCode = res.statusCode || 0
            // 404/410 表示域名可达但指针尚不存在（暂无可用版本），视为 missing 而非源故障
            if (statusCode === 404 || statusCode === 410) {
              res.resume()
              req.destroy()
              logger.debug(
                LogCategory.SYSTEM,
                `[AutoUpdater] 探针指针不存在 (${statusCode}): ${probeUrl}`
              )
              finish('missing')
              return
            }

            if (track !== 'r2') {
              res.resume()
              req.destroy()
              if (statusCode > 0 && statusCode < 500) {
                finish('alive')
                return
              }
              logger.warn(
                LogCategory.SYSTEM,
                `[AutoUpdater] 探针服务端异常 (${statusCode}): ${probeUrl}`
              )
              finish('down')
              return
            }

            if (statusCode < 200 || statusCode >= 300) {
              res.resume()
              req.destroy()
              logger.warn(
                LogCategory.SYSTEM,
                `[AutoUpdater] R2 指针请求异常 (${statusCode}): ${probeUrl}`
              )
              finish('down')
              return
            }

            const chunks: Buffer[] = []
            let totalBytes = 0
            res.on('data', (chunk: Buffer | string) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              totalBytes += buf.length
              if (totalBytes > AutoUpdateService.POINTER_MAX_BYTES) {
                req.destroy()
                logger.warn(
                  LogCategory.SYSTEM,
                  `[AutoUpdater] R2 指针响应体超过 64KB 上限: ${probeUrl}`
                )
                finish('down')
                return
              }
              chunks.push(buf)
            })

            res.on('end', () => {
              if (isResolved) return
              try {
                const raw = Buffer.concat(chunks).toString('utf8')
                const parsed = JSON.parse(raw)
                const rawFeedPath = parsed?.feedBasePath || parsed?.version
                if (!AutoUpdateService.isSafeFeedBasePath(rawFeedPath)) {
                  logger.warn(
                    LogCategory.SYSTEM,
                    `[AutoUpdater] R2 指针 feedBasePath/version 非法: ${String(rawFeedPath)} (${probeUrl})`
                  )
                  finish('down')
                  return
                }
                this.lastRemotePointer = parsed as Partial<LatestJsonExtension>
                this.configureFeedUrl('r2', rawFeedPath)
                finish('alive')
              } catch (parseErr: any) {
                logger.warn(
                  LogCategory.SYSTEM,
                  `[AutoUpdater] R2 指针 JSON 解析失败: ${parseErr?.message ?? parseErr} (${probeUrl})`
                )
                finish('down')
              }
            })
          }
        )

        req.on('error', err => {
          req.destroy()
          logger.warn(
            LogCategory.SYSTEM,
            `[AutoUpdater] 探针网络错误: ${err.message} (${probeUrl})`
          )
          finish('down')
        })

        req.on('timeout', () => {
          req.destroy()
        })

        req.end()
      } catch (err: any) {
        logger.warn(
          LogCategory.SYSTEM,
          `[AutoUpdater] 探针构造请求异常: ${err?.message ?? err} (${probeUrl})`
        )
        finish('down')
      }
    })
  }

  private recordPendingFollowUpCheck(next: {
    manual: boolean
    origin: UpdateCheckOrigin
    intentGeneration?: number
  }): void {
    const existing = this.pendingFollowUpCheck
    if (!existing) {
      this.pendingFollowUpCheck = next
      return
    }
    // 手动检查优先级最高（含重置降级源语义）；同为非手动时保留最新请求/代际
    if (existing.manual && !next.manual) {
      return
    }
    this.pendingFollowUpCheck = next
  }

  private drainPendingFollowUpCheck(): Promise<UpdateState> {
    const pending = this.pendingFollowUpCheck
    this.pendingFollowUpCheck = null
    if (!pending) {
      return this.inFlightCheck ?? Promise.resolve(this.getState())
    }
    if (
      pending.origin === 'enable-transition' &&
      (this.state.status === 'downloading' ||
        this.state.status === 'downloaded' ||
        this.state.status === 'installing')
    ) {
      return Promise.resolve(this.getState())
    }
    return this.checkForUpdates(pending.manual, pending.origin, pending.intentGeneration)
  }

  /**
   * 触发更新检查
   * @param manual 是否为用户主动点击触发（手动触发会在界面显示 loading 与明确提示）
   * @param origin 检查来源：manual / background / enable-transition
   * @param intentGeneration 仅 enable-transition 使用的代际号，用于阻断过期副作用
   */
  public async checkForUpdates(
    manual = false,
    origin: UpdateCheckOrigin = manual ? 'manual' : 'background',
    intentGeneration?: number
  ): Promise<UpdateState> {
    if (this.updatePolicy.managedByStore) {
      return this.getState()
    }
    if (origin === 'background' && !this.autoUpdateEnabled) {
      return this.getState()
    }
    if (origin === 'enable-transition' && !this.isEnableTransitionValid(intentGeneration)) {
      logger.debug(
        LogCategory.SYSTEM,
        `[AutoUpdater] enable-transition 检查意图已过期，跳过 (gen=${intentGeneration}, current=${this.preferenceGeneration})`
      )
      return this.getState()
    }
    // A6 · 并发复用锁：5s 首检 / 4h 轮询 / 手动检查三路并发时复用进行中任务，避免状态机跳变；
    // 若在途任务为已过期的 enable-transition（可能在探针或检查前被 stale guard 中止），
    // 则记录待补发请求并在旧任务结束后按结果决定重发，避免新代际或手动检查被吞。
    if (this.inFlightCheck) {
      const inFlightMeta = this.inFlightCheckMeta
      const inFlightMayAbortAsStale =
        inFlightMeta?.origin === 'enable-transition' &&
        !this.isEnableTransitionValid(inFlightMeta.intentGeneration)
      if (!inFlightMayAbortAsStale) {
        return this.inFlightCheck
      }
      this.recordPendingFollowUpCheck({ manual, origin, intentGeneration })
      const settledInFlight = this.inFlightCheck
      return settledInFlight.then(() => {
        if (inFlightMeta.abortedAsStale) {
          return this.drainPendingFollowUpCheck()
        }
        this.pendingFollowUpCheck = null
        return this.getState()
      })
    }

    const meta = {
      manual,
      origin,
      intentGeneration,
      abortedAsStale: false
    }
    this.inFlightCheckMeta = meta
    const runPromise = this.runCheckForUpdates(manual, origin, intentGeneration, meta).finally(
      () => {
        if (this.inFlightCheck === runPromise) {
          this.inFlightCheck = null
          this.inFlightCheckMeta = null
        }
      }
    )
    this.inFlightCheck = runPromise
    return runPromise
  }

  /**
   * 执行一次完整的更新检查流程（供 checkForUpdates 串接，见 A6 并发复用锁）
   */
  private async runCheckForUpdates(
    manual: boolean,
    origin: UpdateCheckOrigin,
    intentGeneration?: number,
    meta?: { abortedAsStale: boolean }
  ): Promise<UpdateState> {
    const invalidFeedError = this.getInvalidTestFeedOverrideError()
    if (invalidFeedError) {
      logger.error(LogCategory.SYSTEM, `[AutoUpdater] ${invalidFeedError}`)
      this.isChecking = false
      this.updateState({
        status: 'error',
        isMandatory: false,
        error: invalidFeedError
      })
      return this.getState()
    }

    const prevStatus = this.state.status
    this.isChecking = true
    this.updateState({
      status: 'checking',
      error: null
    })

    try {
      if (this.initPromise) {
        await this.initPromise
      }
      const updater = await this.getAutoUpdater()
      if (origin === 'enable-transition' && !this.isEnableTransitionValid(intentGeneration)) {
        if (meta) {
          meta.abortedAsStale = true
        }
        logger.debug(
          LogCategory.SYSTEM,
          `[AutoUpdater] enable-transition 检查意图已过期（探针前中止），gen=${intentGeneration}`
        )
        if (this.state.status === 'checking') {
          this.updateState({
            status: prevStatus === 'checking' ? 'idle' : prevStatus,
            error: null
          })
        }
        return this.getState()
      }
      ;(updater as any).disableDifferentialDownload = !this.allowDifferentialCache
      // 每次检查前清空上次缓存的远端指针元数据，避免复用过期版本信息
      this.lastRemotePointer = null

      // 手动触发视为显式重试意愿：复位降级旗标并切回当前区域默认首选源，
      // 避免一次网络抖动/回源超时将客户端永久钉在全量+备用源（修复 P0-5）。
      if (manual) {
        const preferredTrack: UpdateTrack =
          this.resolveLocalFeedOverride() || this.isAlightEdition()
            ? 'r2'
            : resolveAppRegion() === 'intl'
              ? 'github'
              : 'r2'
        this.hasTriedFailover = false
        this.isFullDownloadFallback = false
        ;(updater as any).disableDifferentialDownload = !this.allowDifferentialCache
        if (this.state.currentTrack !== preferredTrack) {
          logger.info(
            LogCategory.SYSTEM,
            `[AutoUpdater] 手动检查重置更新源: ${this.state.currentTrack} -> ${preferredTrack}`
          )
          if (preferredTrack === 'github') {
            // INTL 轨道 probeEndpoint('github') 仅做 HEAD 探活不改 FeedURL，必须显式切回 github
            this.configureFeedUrl('github')
          } else {
            this.state.currentTrack = preferredTrack
          }
        }
      }

      // 探针健康预检：仅当首选源「真不可达」且本轮尚未探查时，静默平滑降级。
      // missing（指针不存在/暂无可用版本）不算源故障，避免无谓切源（修复 P0-7 / R2-04）。
      const probeResult = await this.probeEndpoint(this.state.currentTrack)
      if (probeResult === 'down' && this.resolveLocalFeedOverride()) {
        throw new Error('本地回环测试更新源不可达（已禁用跨网 Failover 至 GitHub）')
      }
      if (probeResult === 'down' && !this.hasTriedFailover) {
        const fallbackTrack: UpdateTrack = this.state.currentTrack === 'r2' ? 'github' : 'r2'
        logger.warn(
          LogCategory.SYSTEM,
          `[AutoUpdater] 首选源 ${this.state.currentTrack} 探针不可达，平滑降级至备用源 ${fallbackTrack}`
        )
        this.hasTriedFailover = true
        if (fallbackTrack === 'r2') {
          // R2-03：INTL 降级至 R2 前必须先异步解析单对象指针
          const fallbackProbe = await this.probeEndpoint('r2')
          if (fallbackProbe === 'missing') {
            this.updateState({ status: 'not-available', isMandatory: false, error: null })
            return this.getState()
          }
          if (fallbackProbe === 'down') {
            throw new Error('备用源 R2 单对象指针不可达或解析失败')
          }
        } else {
          this.configureFeedUrl(fallbackTrack)
        }
      } else if (probeResult === 'missing') {
        logger.debug(
          LogCategory.SYSTEM,
          `[AutoUpdater] 首选源 ${this.state.currentTrack} 指针不存在（暂无可用版本），保持当前源`
        )
        if (this.state.currentTrack === 'r2') {
          // R2-04：路线 B 下 R2 指针 404 时提前返回 not-available，严禁继续请求已废除的根路径 yml
          this.updateState({ status: 'not-available', isMandatory: false, error: null })
          return this.getState()
        }
      }

      // INTL GitHub track：尝试拉取 GitHub Releases latest.json 指针以补齐 V2 复合短路元数据
      if (this.state.currentTrack === 'github' && !this.lastRemotePointer && !isTestEnvironment()) {
        this.lastRemotePointer = await this.fetchGithubLatestPointer()
      }

      // 分平台复合短路判定（Spec v2.8 §2.3(3) & §3.2）：
      // 当远端 latest.json 为 schemaVersion >= 2 且本地 build-identity.json 存在时，
      // 若壳与私有内容均未变化且无强更/引擎升级门槛，则跳过整包更新并触发双引擎热更新检查。
      if (this.lastRemotePointer?.schemaVersion && this.lastRemotePointer.schemaVersion >= 2) {
        const localIdentity = this.loadLocalBuildIdentity()
        const { needsShellUpgrade, hasBrokenEngine } = engineHotUpdateService.getShellUpgradeFlags()
        const decision = evaluateShellShortCircuit({
          localIdentity,
          currentPlatform: `${process.platform}-${process.arch}`,
          remoteVersion: this.lastRemotePointer.version || '',
          remoteSchemaVersion: this.lastRemotePointer.schemaVersion,
          remoteShellBuildSha: this.lastRemotePointer.shellBuildSha,
          remotePrivateContentShaByPlatform: this.lastRemotePointer.privateContentShaByPlatform,
          remoteMinVersion: this.lastRemotePointer.minVersion || '',
          needsShellUpgrade,
          isManual: manual,
          hasBrokenEngine
        })
        if (decision.action === 'not-available') {
          this.updateState({ status: 'not-available', isMandatory: false, error: null })
          return this.getState()
        }
        if (decision.action === 'hot-engine-only') {
          if (origin === 'enable-transition' && !this.isEnableTransitionValid(intentGeneration)) {
            if (meta) {
              meta.abortedAsStale = true
            }
            logger.debug(
              LogCategory.SYSTEM,
              `[AutoUpdater] enable-transition 检查意图已过期（跳过双引擎热更新检查），gen=${intentGeneration}`
            )
            this.updateState({ status: 'not-available', isMandatory: false, error: null })
            return this.getState()
          }
          logger.info(
            LogCategory.SYSTEM,
            '[AutoUpdater] 分平台复合短路命中 (same_shell_and_private_content)，跳过整包安装并触发双引擎热更新检查'
          )
          void engineHotUpdateService.checkAllEngines().catch(err => {
            logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 触发双引擎热更新检查失败:', err)
          })
          this.updateState({ status: 'not-available', isMandatory: false, error: null })
          return this.getState()
        }
        logger.info(
          LogCategory.SYSTEM,
          `[AutoUpdater] 复合短路裁决为整包升级 (reason=${decision.reason})，继续执行 electron-updater`
        )
      }

      if (origin === 'enable-transition' && !this.isEnableTransitionValid(intentGeneration)) {
        if (meta) {
          meta.abortedAsStale = true
        }
        logger.debug(
          LogCategory.SYSTEM,
          `[AutoUpdater] enable-transition 检查意图已过期（发起检查前中止），gen=${intentGeneration}`
        )
        if (this.state.status === 'checking') {
          this.updateState({
            status: prevStatus === 'checking' ? 'idle' : prevStatus,
            error: null
          })
        }
        return this.getState()
      }

      // 复用已解析实例：严禁二次 getAutoUpdater() 再解构，避免沿用未校验的 undefined 实例
      await updater.checkForUpdates()
    } catch (err: any) {
      logger.error(LogCategory.SYSTEM, '[AutoUpdater] 检查更新异常:', err)
      await this.handleUpdateError(err, 'check', manual)
    } finally {
      this.isChecking = false
    }

    return this.getState()
  }

  /**
   * 开始下载可用更新包
   */
  public async startDownload(): Promise<void> {
    if (this.updatePolicy.managedByStore) {
      return
    }
    if (this.state.status === 'downloading') {
      return
    }

    if (!this.activeUpdateInfo) {
      logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 没有可下载的更新元数据，重新触发检查')
      await this.checkForUpdates(true)
      return
    }

    // 检查本地缓存中是否已存在有效安装包（复用防重下）
    const cachedFilePath = await this.verifyLocalCachedInstaller(this.activeUpdateInfo)
    if (cachedFilePath) {
      logger.debug(
        LogCategory.SYSTEM,
        `[AutoUpdater] 命中本地完整安装包缓存，跳过下载: ${cachedFilePath}`
      )
      const cachedStat = await fs.promises.stat(cachedFilePath)
      this.updateState({
        status: 'downloaded',
        downloadedFilePath: cachedFilePath,
        progress: {
          percent: 100,
          transferred: cachedStat.size,
          total: cachedStat.size,
          bytesPerSecond: 0
        }
      })
      return
    }

    this.updateState({
      status: 'downloading',
      error: null
    })

    // 磁盘空间预检（工单 08 · P1）：全量包 600MB~800MB，空间不足提前失败避免半成品污染缓存
    const approxBytes = this.activeUpdateInfo?.files?.[0]?.size || 800 * 1024 * 1024
    const hasSpace = this.preflightDiskSpace(approxBytes)
    if (!hasSpace) {
      return
    }

    // 启动停滞看门狗（首字节到达前也受保护）
    this.resetDownloadStallWatchdog(true)

    try {
      if (this.initPromise) {
        await this.initPromise
      }
      const updater = await this.getAutoUpdater()
      await updater.downloadUpdate()
    } catch (err: any) {
      this.stopDownloadStallWatchdog()
      logger.error(LogCategory.SYSTEM, '[AutoUpdater] 下载更新异常:', err)
      await this.handleUpdateError(err, 'download')
    }
  }

  /**
   * 单飞首次更新检查（Spec §2.1 / Ticket 02）：
   * - 未确认态由 initializeMinimalServices() 触发 `{ allowDifferentialCache: false }`，禁止写入区域差分缓存；
   * - 确认后由 initializeFullServices() 触发 `{ allowDifferentialCache: true }`，与前者共享同一单飞锁防双下载/双提示。
   */
  public scheduleInitialCheck(options: { allowDifferentialCache: boolean }): Promise<UpdateState> {
    if (this.updatePolicy.managedByStore) {
      return Promise.resolve(this.getState())
    }
    this.allowDifferentialCache = Boolean(options.allowDifferentialCache)
    if (this.cachedAutoUpdater) {
      ;(this.cachedAutoUpdater as any).disableDifferentialDownload = !this.allowDifferentialCache
    }
    if (!this.autoUpdateEnabled) {
      return Promise.resolve(this.getState())
    }
    if (this.initialCheckPromise) {
      return this.initialCheckPromise
    }
    this.ensureUpdaterInitialized()
    this.initialCheckPromise = this.checkForUpdates(false, 'background').catch(err => {
      this.initialCheckPromise = null
      logger.warn(LogCategory.SYSTEM, '[AutoUpdater] scheduleInitialCheck 执行异常:', err)
      return this.getState()
    })
    return this.initialCheckPromise
  }

  public isDifferentialCacheAllowed(): boolean {
    return this.allowDifferentialCache
  }

  /**
   * 仅在 B7 before-quit 且 isRegionRelaunch === true 时临时置 autoInstallOnAppQuit = false，
   * 并返回还原闭包供 finally 恢复原值，绝不影响普通退出自动安装行为（Spec §2.1 / §2.3）。
   */
  public temporarilyDisableAutoInstallOnAppQuit(): () => void {
    const updater = this.cachedAutoUpdater
    if (!updater) {
      return () => undefined
    }
    const prev = updater.autoInstallOnAppQuit
    updater.autoInstallOnAppQuit = false
    return () => {
      updater.autoInstallOnAppQuit = prev
    }
  }

  /**
   * 退出应用并安装更新（包含四步优雅关停与释放锁机制）
   */
  public async quitAndInstall(): Promise<void> {
    if (this.updatePolicy.managedByStore) {
      return
    }
    if (isQuittingForRegionSwitch()) {
      logger.info(
        LogCategory.SYSTEM,
        '[AutoUpdater] 当前正处于跨区重启退出流程，推迟 quitAndInstall 执行'
      )
      return
    }
    logger.debug(LogCategory.SYSTEM, '[AutoUpdater] 用户触发立即重启安装，启动四步优雅关停握手...')
    this.updateState({ status: 'installing' })

    // 非 Windows 平台（macOS DMG 或 Linux DEB/RPM）：打开安装包引导用户覆盖安装
    if (process.platform !== 'win32') {
      if (this.state.downloadedFilePath && fs.existsSync(this.state.downloadedFilePath)) {
        logger.debug(
          LogCategory.SYSTEM,
          `[AutoUpdater] 跨平台打开安装包: ${this.state.downloadedFilePath}`
        )
        await shell.openPath(this.state.downloadedFilePath)
      }
      return
    }

    // Windows 平台：四步关停握手（P0-6 · ShutdownCoordinator 失败语义表）
    // 组合根注入关停能力，逐项落地 §2.7.3 判定表，消除历史空 catch 与 500ms 魔数。
    const caps = this.buildShutdownCapabilities()

    const outcome = await runShutdownSequenceWithOverallTimeout(caps, () =>
      runShutdownSequence(caps)
    )

    if (!outcome.canProceed) {
      // 阻断：不调用 quitAndInstall，置为可重试状态（UI 提示用户重试关停）
      const blocked = outcome.blockedBy.join(', ')
      logger.error(
        LogCategory.SYSTEM,
        `[AutoUpdater] 关停握手被阻断(${blocked})，不执行安装，等待用户重试`
      )
      this.updateState({
        status: 'error',
        error: `关停失败(${blocked})，请重试或手动重启后更新`,
        isMandatory: false // A7 红线：error 状态绝不进入强更分支
      })
      return
    }

    // 第 4 步: 全部阻断步骤通过 → 静默提权覆盖安装（isSilent, isForceRunAfter）
    logger.debug(
      LogCategory.SYSTEM,
      '[AutoUpdater] 关停握手通过，执行 autoUpdater.quitAndInstall(true, true)'
    )
    try {
      if (this.initPromise) {
        await this.initPromise
      }
      const updater = await this.getAutoUpdater()
      // Spec §2.3 / Ticket 05：更新器 quitAndInstall 重启前同步清理双哨兵，防误判为脏退出
      try {
        const { clearSessionSentinelsSync } = await import('../database/dirty-exit-sentinel')
        clearSessionSentinelsSync()
      } catch {
        // 忽略清理异常，不阻断更新安装
      }
      updater.quitAndInstall(true, true)
    } catch (quitErr: any) {
      logger.error(LogCategory.SYSTEM, '[AutoUpdater] quitAndInstall 异常，尝试强制退出:', quitErr)
      app.quit()
    }
  }

  /**
   * 组装 ShutdownCoordinator 所需的关停能力（§2.7.2 四步）。
   * 每步独立 require，避免模块加载顺序导致的启动期耦合；失败语义由编排器判定。
   */
  private buildShutdownCapabilities(): ShutdownCapabilities {
    return {
      checkpointWal: async () => {
        const { databaseService } = require('../database/database-service')
        const db = databaseService?.db
        if (!db) {
          // 无活跃 DB（如未初始化）视为无写者，非 busy
          return { busy: false }
        }
        logger.debug(LogCategory.SYSTEM, '[AutoUpdater] Step 1: 执行 SQLite WAL Checkpoint...')
        // pragma('wal_checkpoint(TRUNCATE)') 返回 (busy, log, checkpoint) 三元组
        const row = db.pragma('wal_checkpoint(TRUNCATE)') as unknown as [number, number, number]
        const busy = Array.isArray(row) ? Number(row[0]) === 1 : false
        return { busy }
      },
      stopOmni: async () => {
        const { omniService } = require('./omni-service')
        if (!omniService) return
        logger.debug(LogCategory.SYSTEM, '[AutoUpdater] Step 2: 显式停机 omniService 阻断看门狗...')
        await omniService.stop()
      },
      stopLlamaServer: async () => {
        const { llamaServerService } = require('@firefly/electron-llamaIndex-service')
        // 真实停机方法是 stopServer()（历史误调 stop() 因守卫恒 false 导致引擎从未停机）
        if (llamaServerService && typeof llamaServerService.stopServer === 'function') {
          logger.debug(LogCategory.SYSTEM, '[AutoUpdater] Step 2: 停机 llamaServerService...')
          await llamaServerService.stopServer()
        }
      },
      stopLibreOffice: async () => {
        const { libreOfficeDaemonService } = require('./libreoffice-daemon-service')
        if (libreOfficeDaemonService && typeof libreOfficeDaemonService.stopDaemon === 'function') {
          logger.debug(LogCategory.SYSTEM, '[AutoUpdater] Step 2: 停机 libreoffice 守护进程...')
          libreOfficeDaemonService.stopDaemon()
        }
      },
      reapProcesses: async () => {
        // 先执行已注册关停前钩子（非关键扩展，失败不阻断）
        await this.runBeforeQuitHooks()
        logger.debug(LogCategory.SYSTEM, '[AutoUpdater] Step 3: ProcessReaper 清扫所有子进程...')
        const { ProcessReaper } = require('../../main/process-reaper')
        ProcessReaper.getInstance().cleanup()
      }
    }
  }

  /**
   * 注册关停前扩展钩子（工单 07 · P0-6 验收第 1 条）。
   * 其它子系统在 initialize() 阶段调用，把自己的"退出前收尾逻辑"（如 flush 缓冲、
   * 释放单例句柄）挂到关停编排器上。钩子在四步关停握手的 ProcessReaper 清扫前执行。
   * @param name 钩子名（日志定位用）
   * @param fn 钩子函数；抛错由编排器 warn 上报，不阻断关停
   */
  public registerBeforeQuitHook(name: string, fn: () => void | Promise<void>): void {
    this.beforeQuitHooks.push({ name, fn })
    logger.debug(LogCategory.SYSTEM, `[AutoUpdater] 已注册关停前钩子: ${name}`)
  }

  /**
   * 执行所有已注册的关停前钩子。
   * 每个钩子独立 try/catch 显式上报——禁止空 catch 静默降级（AGENTS.md 系统不变量 3）。
   * 钩子属非关键扩展，失败不阻断关停（与 libreoffice 同级语义）。
   */
  private async runBeforeQuitHooks(): Promise<void> {
    if (this.beforeQuitHooks.length === 0) return
    logger.debug(
      LogCategory.SYSTEM,
      `[AutoUpdater] 执行 ${this.beforeQuitHooks.length} 个关停前钩子...`
    )
    for (const hook of this.beforeQuitHooks) {
      try {
        await hook.fn()
        logger.debug(LogCategory.SYSTEM, `[AutoUpdater] 关停前钩子成功: ${hook.name}`)
      } catch (hookErr: any) {
        // 禁止静默降级：钩子失败显式上报后继续，不阻断关停
        logger.warn(
          LogCategory.SYSTEM,
          `[AutoUpdater] 关停前钩子失败(继续): ${hook.name}:`,
          hookErr?.message
        )
      }
    }
  }

  /**
   * 强制更新遮罩的"退出应用"(P0-11)：走同一 ShutdownCoordinator 关停编排，
   * 但去掉"拉起安装器"步，最终 app.exit(0) 仅整体超时兜底，
   * 不触发 before-quit/will-quit（与安全重启铁律一致）。
   */
  public async exitAppForUpdate(): Promise<void> {
    logger.info(
      LogCategory.SYSTEM,
      '[AutoUpdater] update:exit-app 走 ShutdownCoordinator 关停编排(去安装步)...'
    )
    const caps = this.buildShutdownCapabilities()
    const outcome = await runShutdownSequenceWithOverallTimeout(caps, () =>
      runShutdownSequence(caps)
    )

    if (!outcome.canProceed) {
      const blocked = outcome.blockedBy.join(', ')
      logger.error(
        LogCategory.SYSTEM,
        `[AutoUpdater] exit-app 关停被阻断(${blocked})，仍 app.exit(0) 兜底退出`
      )
    }
    // P0-11: 最终 app.exit(0) 直接退出，不触发 before-quit/will-quit
    app.exit(0)
  }

  /**
   * 校验本地缓存目录中是否存在可用且未损坏的完整安装包（流式异步计算哈希，杜绝大文件内存溢出）
   */
  public async verifyLocalCachedInstaller(info: UpdateInfo): Promise<string | null> {
    try {
      if (this.initPromise) {
        await this.initPromise
      }
      const updater = await this.getAutoUpdater()
      const helper = (updater as any).downloadedUpdateHelper
      const cachedFile = helper?.file || helper?.downloadedFileInfo?.filePath
      if (cachedFile) {
        const stat = await fs.promises.stat(cachedFile)
        const primaryFile = info.files?.[0]
        if (primaryFile && primaryFile.size && stat.size === primaryFile.size) {
          // 校验 SHA-512 (流式计算)
          if (primaryFile.sha512) {
            const computedSha512 = await new Promise<string>((resolve, reject) => {
              const hash = crypto.createHash('sha512')
              const stream = fs.createReadStream(cachedFile)
              stream.on('data', chunk => hash.update(chunk))
              stream.on('end', () => resolve(hash.digest('base64')))
              stream.on('error', reject)
            })
            if (computedSha512 === primaryFile.sha512) {
              return cachedFile
            }
          } else {
            return cachedFile
          }
        }
      }
    } catch {
      // 校验失败则返回 null 正常走下载流程
    }
    return null
  }

  /**
   * INTL GitHub 通道拉取 latest.json 指针（有界超时，非 200 返回 null 走保守整包更新）
   */
  private async fetchGithubLatestPointer(): Promise<Partial<LatestJsonExtension> | null> {
    const pointerFile = this.resolvePointerFilename()
    const githubRepo = this.resolveGithubRepo()
    const url = `https://github.com/${this.GITHUB_OWNER}/${githubRepo}/releases/latest/download/${pointerFile}?t=${Date.now()}`
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.PROBE_TIMEOUT_MS)
      try {
        const res = await fetch(url, {
          headers: { 'Cache-Control': 'no-cache' },
          signal: controller.signal
        })
        if (!res.ok) return null
        const parsed = (await res.json()) as Partial<LatestJsonExtension>
        return parsed && typeof parsed === 'object' ? parsed : null
      } finally {
        clearTimeout(timer)
      }
    } catch (err) {
      logger.debug(LogCategory.SYSTEM, `[AutoUpdater] INTL GitHub 指针获取跳过 (${url}):`, err)
      return null
    }
  }

  /**
   * 读取随包 build-identity.json（用于分平台复合短路判定）；缺失或解析失败返回 null（按保守整包处理）
   */
  private loadLocalBuildIdentity(): BundledBuildIdentity | null {
    const candidates = [
      path.join(process.resourcesPath || '', 'configs', 'build-identity.json'),
      path.join(process.resourcesPath || '', 'extraResources', 'configs', 'build-identity.json'),
      path.join(process.cwd(), 'build', 'extraResources', 'configs', 'build-identity.json')
    ]
    for (const p of candidates) {
      if (!p || !fs.existsSync(p)) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as BundledBuildIdentity
        if (parsed?.schemaVersion === 2 && parsed.shellBuildSha && parsed.privateContentSha) {
          return parsed
        }
      } catch (err) {
        logger.warn(
          LogCategory.SYSTEM,
          `[AutoUpdater] 读取本地 build-identity.json 失败 (${p}):`,
          err
        )
      }
    }
    return null
  }

  /**
   * 评估是否触发强制更新（工单 09 · A7 三分支红线 + P1-15 minVersion 安全解析）。
   * 仅允许在 phase==='update-available' 事件内调用；error 事件绝不进入本分支。
   * minVersion 缺失 / 非法 semver / prerelease 一律 logger.warn 并按"不强制"处理。
   */
  private evaluateMandatoryUpdate(minVersion?: string): boolean {
    if (this.updatePolicy.managedByStore) {
      return false
    }
    const currentVersion = this.state.currentVersion

    // 分支 1：minVersion 缺失 → 不强制
    if (!minVersion) {
      logger.debug(LogCategory.SYSTEM, '[AutoUpdater] 无 minVersion 门禁，按常规更新处理')
      return false
    }

    // 分支 2：非法 semver → warn + 不强制（严禁漏阻断/误阻断）
    if (!semver.valid(minVersion)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] minVersion 非法 semver ("${minVersion}")，安全降级为不强制更新`
      )
      return false
    }

    // 分支 3：prerelease 版本 → warn + 不强制（避免预发布标签干扰门禁判定）
    if (semver.prerelease(minVersion)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] minVersion 为 prerelease ("${minVersion}")，安全降级为不强制更新`
      )
      return false
    }

    // 分支 4：当前版本非法 → 不强制（防御性，正常不应发生）
    if (!semver.valid(currentVersion)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] 当前版本 "${currentVersion}" 非法 semver，无法判定强更门禁，按不强制处理`
      )
      return false
    }

    // 分支 5：三者齐备 → 比对版本
    if (semver.lt(currentVersion, minVersion)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] 当前版本 ${currentVersion} 低于最低要求版本 ${minVersion}，触发强制更新！`
      )
      return true
    }

    return false
  }

  /**
   * 处理三级降级与错误闭环
   */
  private async handleUpdateError(
    error: any,
    phase: 'check' | 'download',
    isManual = false
  ): Promise<void> {
    const errorMsg = error?.message || String(error)
    logger.warn(
      LogCategory.SYSTEM,
      `[AutoUpdater] 发生更新错误 (阶段=${phase}, 当前源=${this.state.currentTrack}): ${errorMsg}`
    )

    const updater = await this.getAutoUpdater()

    // L1 -> L2: 差分下载失败自动回退同源全量下载
    if (phase === 'download' && !this.isFullDownloadFallback) {
      logger.debug(
        LogCategory.SYSTEM,
        '[AutoUpdater] L1 -> L2 降级: 差分增量下载失败，切换为同源全量下载重试...'
      )
      this.isFullDownloadFallback = true
      updater.disableDifferentialDownload = true
      try {
        await updater.downloadUpdate()
        return
      } catch (fullErr) {
        logger.error(LogCategory.SYSTEM, '[AutoUpdater] 全量下载重试失败:', fullErr)
      }
    }

    // L2 -> L3: 同源全量失败或网络断流，故障转移至异地双轨备用源（本地回环或非法测试源模式严禁跨网逃逸）
    if (
      !this.hasTriedFailover &&
      !this.resolveLocalFeedOverride() &&
      !this.getInvalidTestFeedOverrideError()
    ) {
      const fallbackTrack: UpdateTrack = this.state.currentTrack === 'r2' ? 'github' : 'r2'
      logger.debug(
        LogCategory.SYSTEM,
        `[AutoUpdater] L2 -> L3 降级: 触发双轨 Failover 切换至备用源: ${fallbackTrack}`
      )
      this.hasTriedFailover = true
      this.isFullDownloadFallback = false
      updater.disableDifferentialDownload = false

      if (fallbackTrack === 'r2') {
        // R2-03：错误降级切换至 R2 前必须先异步解析单对象指针
        const fallbackProbe = await this.probeEndpoint('r2')
        if (fallbackProbe === 'missing') {
          this.updateState({ status: 'not-available', isMandatory: false, error: null })
          return
        }
        if (fallbackProbe === 'alive') {
          try {
            await updater.checkForUpdates()
            return
          } catch (failoverErr) {
            logger.error(LogCategory.SYSTEM, '[AutoUpdater] 备用源 R2 重试依然失败:', failoverErr)
          }
        }
      } else {
        this.configureFeedUrl(fallbackTrack)
        try {
          await updater.checkForUpdates()
          return
        } catch (failoverErr) {
          logger.error(LogCategory.SYSTEM, '[AutoUpdater] 备用源重试依然失败:', failoverErr)
        }
      }
    }

    // 全部降级路径耗尽，进入 error 终端状态
    this.updateState({
      status: 'error',
      error: errorMsg,
      isMandatory: false // A7 红线：error 事件（check/download 网络失败）绝不进入强更分支
    })
  }

  /**
   * 注册 electron-updater 原生事件流
   */
  /**
   * 重置下载停滞看门狗（工单 08 · P1）。
   * @param progressed 本次进度回调是否观测到字节净进展；有进展则重置计时，无进展则保留原计时。
   */
  private resetDownloadStallWatchdog(progressed: boolean): void {
    if (!progressed) {
      return
    }
    if (this.stallWatchdogTimer) {
      clearTimeout(this.stallWatchdogTimer)
    }
    this.stallWatchdogTimer = setTimeout(() => {
      this.stallWatchdogTimer = null
      if (this.state.status !== 'downloading') {
        return
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[AutoUpdater] 下载停滞超时 (${this.DOWNLOAD_STALL_TIMEOUT_MS}ms 零字节进展)，触发降级重试`
      )
      // 视为下载阶段错误，进入 L1->L2->L3 降级链
      this.handleUpdateError(new Error('下载停滞：连接长时间无字节进展'), 'download').catch(
        () => {}
      )
    }, this.DOWNLOAD_STALL_TIMEOUT_MS)
  }

  /**
   * 停止下载停滞看门狗（下载完成/失败/取消时调用）
   */
  private stopDownloadStallWatchdog(): void {
    if (this.stallWatchdogTimer) {
      clearTimeout(this.stallWatchdogTimer)
      this.stallWatchdogTimer = null
    }
  }

  /**
   * 磁盘空间预检（工单 08 · P1）。
   * 下载前校验缓存卷剩余空间是否满足全量安装包所需，避免 ENOSPC 导致的
   * 半成品 pending 恢复包污染缓存与后续差分组装。
   * 复用 file-download-service 的 checkDiskSpace（防重复造轮子），512MB 缓冲。
   * @returns true 表示空间充足（或预检不可用）可继续；false 表示空间不足已置 error 状态。
   */
  private preflightDiskSpace(totalBytes: number): boolean {
    try {
      const cacheDir = path.dirname(app.getPath('userData'))
      const result = checkDiskSpace(cacheDir, {
        archiveBytes: totalBytes,
        maxUncompressedBytes: 0,
        extraBufferBytes: 512 * 1024 * 1024
      })
      if (!result.sufficient) {
        const availMB = Math.floor(result.availableBytes / (1024 * 1024))
        const needMB = Math.floor(result.requiredBytes / (1024 * 1024))
        logger.error(
          LogCategory.SYSTEM,
          `[AutoUpdater] 磁盘空间不足: 可用 ${availMB}MB < 所需 ${needMB}MB (含 512MB 缓冲)`
        )
        this.updateState({
          status: 'error',
          error: `磁盘空间不足：需约 ${needMB}MB，当前可用 ${availMB}MB，请清理后重试`,
          isMandatory: false // A7 红线：error 状态不进入强更分支
        })
        return false
      }
      logger.debug(
        LogCategory.SYSTEM,
        `[AutoUpdater] 磁盘空间预检通过: 可用 ${Math.floor(result.availableBytes / (1024 * 1024))}MB`
      )
      return true
    } catch (err: any) {
      // 预检自身失败（如 statfs 不可用）不应阻断下载，显式 warn 后放行
      logger.warn(LogCategory.SYSTEM, `[AutoUpdater] 磁盘空间预检跳过: ${err?.message ?? err}`)
      return true
    }
  }

  private setupUpdaterListeners(): void {
    const updater = this.getLoadedAutoUpdater()
    if (!updater) return
    updater.on('checking-for-update', () => {
      logger.debug(LogCategory.SYSTEM, '[AutoUpdater] 正在检索云端更新清单...')
      this.updateState({ status: 'checking', error: null })
    })

    updater.on('update-available', (info: UpdateInfo & { minVersion?: string }) => {
      logger.info(
        LogCategory.SYSTEM,
        `[AutoUpdater] 发现新版本: ${info.version} (当前: ${this.state.currentVersion})`
      )
      this.activeUpdateInfo = info

      // A7 · 强更三分支红线：仅当 phase==='update-available' && semver.valid(minVersion) && current<minVersion
      // 三者齐备时才触发；error 事件（check/download 网络失败）绝不进入此分支，避免离线误锁死。
      // error 事件在下方 handleUpdateError 中仅置 error 状态、isMandatory 永不被置 true。
      const isMandatory = this.evaluateMandatoryUpdate(info.minVersion)

      this.updateState({
        status: 'available',
        latestVersion: info.version,
        minVersion: info.minVersion || null,
        isMandatory,
        releaseDate: info.releaseDate || null,
        releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : null,
        error: null
      })

      // 仅当开启自动更新或命中强制更新门禁时才自动启动下载；关闭态常规新版停留在 available 等待用户手动触发
      if (this.autoUpdateEnabled || isMandatory) {
        this.startDownload().catch(err => {
          logger.warn(LogCategory.SYSTEM, '[AutoUpdater] 静默启动下载失败:', err)
        })
      } else {
        logger.info(
          LogCategory.SYSTEM,
          '[AutoUpdater] 自动更新已关闭且非强制更新，保持 available 状态等待用户手动下载'
        )
      }
    })

    updater.on('update-not-available', (info: UpdateInfo) => {
      logger.info(LogCategory.SYSTEM, `[AutoUpdater] 已是最新版本: ${info.version}`)
      this.activeUpdateInfo = null
      this.updateState({
        status: 'not-available',
        latestVersion: info.version,
        error: null,
        progress: null,
        isMandatory: false // A7 红线：非 available 状态显式复位强更，防残留 true 误弹遮罩
      })
    })

    updater.on('download-progress', (progressObj: any) => {
      const transferred = progressObj.transferred || 0
      const lastTransferred = this.state.progress?.transferred || 0
      this.updateState({
        status: 'downloading',
        progress: {
          percent: Math.round(progressObj.percent || 0),
          transferred,
          total: progressObj.total || 0,
          bytesPerSecond: progressObj.bytesPerSecond || 0
        }
      })
      // 停滞看门狗喂狗（工单 08 · P1）：只要字节数有净进展即重置计时；
      // 捕获长时间零进展的僵死连接，触发 L1->L2/L3 降级而非无限挂起。
      this.resetDownloadStallWatchdog(transferred > lastTransferred)
    })

    updater.on('update-downloaded', (event: any) => {
      logger.info(
        LogCategory.SYSTEM,
        `[AutoUpdater] 更新包已成功下载完毕: ${event?.downloadedFile || ''}`
      )
      this.stopDownloadStallWatchdog()
      this.updateState({
        status: 'downloaded',
        downloadedFilePath: event?.downloadedFile || null,
        progress: {
          percent: 100,
          transferred: this.state.progress?.total || 0,
          total: this.state.progress?.total || 0,
          bytesPerSecond: 0
        }
      })
    })

    updater.on('error', (err: any) => {
      logger.error(LogCategory.SYSTEM, '[AutoUpdater] 监听到底层 Updater 错误:', err)
      this.stopDownloadStallWatchdog()
      this.handleUpdateError(err, this.state.status === 'downloading' ? 'download' : 'check').catch(
        () => {}
      )
    })
  }

  /**
   * 变更状态并向所有渲染窗口广播更新事件（工单 09 · P1-2 推流加固）。
   * - downloading 进度事件做 300ms 节流，避免高频 download-progress 淹没渲染进程；
   * - 终态（downloaded/error/not-available/available/installing/checking 等）立即 flush；
   * - 推送前 `webContents.isDestroyed()` 守卫，防销毁窗口崩溃。
   */
  private updateState(partial: Partial<UpdateState>): void {
    this.state = this.normalizeState({
      ...this.state,
      ...partial
    })

    // 终态或非进度态立即 flush；仅 downloading 持续进度做节流
    const isProgressTick = this.state.status === 'downloading'
    if (!isProgressTick) {
      this.emitState()
      return
    }

    if (this.progressThrottleTimer) {
      return // 节流窗口内，丢弃本次高频进度
    }
    this.progressThrottleTimer = setTimeout(() => {
      this.progressThrottleTimer = null
      // 节流到期时可能已切到终态，终态由自身 flush；此处仅当仍在 downloading 才补发
      if (this.state.status === 'downloading') {
        this.emitState()
      }
    }, this.PROGRESS_THROTTLE_MS)
  }

  /**
   * 唯一对外状态广播入口：经 normalizeState 展开合并必填分发字段，
   * 且 downloadedFilePath 仅留在 Main 进程使用，不下发渲染层（避免泄漏本地文件系统路径）。
   */
  private emitState(): void {
    const stateDTO: UpdateStatePayload = this.getPublicState()
    try {
      const wins = BrowserWindow.getAllWindows()
      for (const win of wins) {
        if (!win.isDestroyed()) {
          win.webContents.send('update:status-changed', stateDTO)
        }
      }
    } catch (err: any) {
      // 广播异常显式上报，禁止静默降级
      logger.warn(LogCategory.SYSTEM, `[AutoUpdater] 状态广播异常: ${err?.message ?? err}`)
    }
    if (this.progressThrottleTimer) {
      clearTimeout(this.progressThrottleTimer)
      this.progressThrottleTimer = null
    }
  }
}

export const autoUpdateService = AutoUpdateService.getInstance()
