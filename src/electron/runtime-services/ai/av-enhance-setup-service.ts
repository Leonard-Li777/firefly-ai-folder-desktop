/**
 * AvEnhanceSetupService — 主进程常驻单飞编排器 (Spec v1.11.1 §2.4 / Ticket 05)
 *
 * 职责边界：
 * 1. Stage 0：唤醒 offline/hibernated Engine、空闲接管外部无令牌宿主，读取并校验权威 models_dir；
 * 2. Stage 0.5：固定锚点 {userData}/run/wemm-models.lock Fencing 互斥锁（O_CREAT|O_EXCL + 10s 心跳 +
 *    >60s 且死进程才回收，ACCESS_DENIED 保守不回收，失锁绝不重建）→ 检查 .migrating → reconcileDirSwitchIntents
 *    清扫残留 → 冻结 latest.json + modelsLock 不可变快照 → 分卷空间预检（扣减已验证 staging 续传字节）；
 * 3. Stage 1：R2 运行时下载（复用 fileDownloadService / extractArchiveSafe）、checkpoint 复用、
 *    minDriver/computeCapability 硬件选型（只读 latest.json 字段，绝不硬编码阈值）、三条终态规则；
 * 4. Stage 2：Desktop 直下三文件 GGUF（blockSize=32MiB，首跳 HTTPS 白名单，<=5 跳重定向，HTTP 407 快败，
 *    av_embed 锁定 language-Q6_K.gguf + mmproj.gguf + audio.gguf）至 .staging/{moduleId}.{digest16}/，
 *    写入 {size,mtimeMs,sha256} 边车与 WeMMModelManifestV1，二次验锁并经 fs-atomics WAL 整目录提交；
 * 5. 单一真值收口与协同卸载：仅写入合法 builtin_modules.install_state，Windows DLL 占用时写
 *    builtin_modules='not_installed' + resource_downloads='pending_delete'（零 CHECK 违规、零自造标记文件）。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { logger, LogCategory } from '@firefly/shared'
import type { ModuleInstallState } from '../database/dao/modular-resource-dao'
import {
  fileDownloadService,
  streamVerifySha256,
  atomicDirectorySwitch,
  reconcileDirSwitchIntents,
  checkDiskSpace,
  safeDeleteDirectory,
  type VerifiedDownloadResult
} from '../system/file-download-service'
import { extractArchiveSafe } from '../system/engine-hot-update-service/archive-extract-safe'
import {
  resolveDefaultUserDataPath,
  defaultBroadcastSetupState,
  createDefaultEngineAdapter,
  createDefaultDaoAdapter,
  createDefaultEngineReadySubscriber,
  createDefaultPowerResumeSubscriber
} from './av-enhance-setup-adapters'
import {
  WemmModelsLockManager,
  toDaoModuleId,
  compareDottedVersion,
  selectRuntimeBackend,
  validateHttpsUrlNoSsrf,
  validateModelDownloadUrl,
  validateModelsDir,
  isPathEqual,
  getVolumeKey,
  readVerifiedSidecar,
  writeVerifiedSidecarAtomic,
  DEFAULT_WEMM_LATEST_URL,
  DEFAULT_WEMM_LATEST_FALLBACK_URL,
  buildGithubReleaseRuntimeFallbackUrl,
  WEMM_MODEL_DOWNLOAD_BLOCK_SIZE,
  WEMM_UNINSTALL_FREE_WAIT_TIMEOUT_MS,
  WEMM_UNINSTALL_FREE_POLL_INTERVAL_MS,
  WEMM_MAX_REDIRECTS,
  type AvEnhanceModuleId,
  type AvEnhanceDaoModuleId,
  type AvEnhanceSetupPhase,
  type AvEnhanceSetupErrorCode,
  type AvEnhanceModuleSetupState,
  type AvEnhanceSetupResult,
  type WeMMModelManifestFileEntry,
  type WeMMModelManifestV1,
  type LatestServerBinaryEntry,
  type LatestServersManifest,
  type WeMMModelsLockFile,
  type SetupReleaseSnapshot,
  type WemmLockHandle,
  type WemmEngineProfileSnapshot,
  type AvEnhanceSetupDaoAdapter,
  type AvEnhanceSetupEngineAdapter,
  type AvEnhanceSetupServiceDeps,
  type RuntimeCheckpointMeta
} from './av-enhance-setup-lock'

export * from './av-enhance-setup-lock'

/**
 * 默认防 SSRF / 防 HTTP 降级 / 限跳 JSON 拉取器：
 * - 强制首跳与每一跳重定向均为 HTTPS 且非私网/环回地址；
 * - 手动跟进重定向，超过 WEMM_MAX_REDIRECTS（5 跳）立即快败；
 * - 遇 HTTP 407 立即快败返回 `{ ok: false, status: 407 }`。
 */
export async function defaultFetchJsonSafe<T>(
  url: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  options?: { allowDevLoopback?: boolean }
): Promise<{ ok: boolean; status: number; data?: T; rawText?: string }> {
  const initialCheck = validateHttpsUrlNoSsrf(url, options)
  if (!initialCheck.ok || !initialCheck.url) {
    return { ok: false, status: 0 }
  }
  let currentUrl = initialCheck.url.toString()
  try {
    for (let hops = 0; hops <= WEMM_MAX_REDIRECTS; hops++) {
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal
      })
      if (res.status === 407) {
        return { ok: false, status: 407 }
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        if (hops >= WEMM_MAX_REDIRECTS) {
          return { ok: false, status: 0 }
        }
        const location = res.headers?.get?.('location')
        if (!location) {
          return { ok: false, status: res.status }
        }
        let resolvedNext: string
        try {
          resolvedNext = new URL(location, currentUrl).toString()
        } catch {
          return { ok: false, status: 0 }
        }
        const nextCheck = validateHttpsUrlNoSsrf(resolvedNext, options)
        if (!nextCheck.ok || !nextCheck.url) {
          return { ok: false, status: 0 }
        }
        currentUrl = nextCheck.url.toString()
        continue
      }
      const rawText = await res.text()
      if (!res.ok) {
        return { ok: false, status: res.status, rawText }
      }
      return { ok: true, status: res.status, data: JSON.parse(rawText) as T, rawText }
    }
    return { ok: false, status: 0 }
  } catch {
    return { ok: false, status: 0 }
  }
}

function resolveDevLatestUrlOverride(): string | undefined {
  const raw = process.env.FIREFLY_WEMM_LATEST_URL?.trim()
  if (!raw) return undefined
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = require('electron')
    if (electron?.app?.isPackaged) {
      return undefined
    }
  } catch {}
  return raw
}

async function defaultProbeModelSourceOrder(
  urls: string[],
  signal?: AbortSignal
): Promise<string[]> {
  if (urls.length <= 1) return urls
  const PROBE_TIMEOUT_MS = 3500
  const results = await Promise.all(
    urls.map(async (url, originalIndex) => {
      const checked = validateHttpsUrlNoSsrf(url)
      if (!checked.ok) {
        return { url, originalIndex, ok: false, elapsedMs: Number.POSITIVE_INFINITY }
      }
      const start = Date.now()
      const probeAc = new AbortController()
      const onParentAbort = () => probeAc.abort()
      signal?.addEventListener('abort', onParentAbort, { once: true })
      const timer = setTimeout(() => probeAc.abort(), PROBE_TIMEOUT_MS)
      try {
        const res = await fetch(url, {
          method: 'HEAD',
          redirect: 'manual',
          signal: probeAc.signal
        })
        const ok = (res.status >= 200 && res.status < 400) || res.status === 405
        return {
          url,
          originalIndex,
          ok,
          elapsedMs: ok ? Date.now() - start : Number.POSITIVE_INFINITY
        }
      } catch {
        return { url, originalIndex, ok: false, elapsedMs: Number.POSITIVE_INFINITY }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onParentAbort)
      }
    })
  )
  return results
    .sort((a, b) => {
      if (a.ok !== b.ok) return a.ok ? -1 : 1
      if (a.elapsedMs !== b.elapsedMs) return a.elapsedMs - b.elapsedMs
      return a.originalIndex - b.originalIndex
    })
    .map(r => r.url)
}

export class AvEnhanceSetupService {
  private static instance: AvEnhanceSetupService | null = null

  /** 只读检查当前单例是否存在在途安装/卸载任务（不触发懒实例化，供休眠协调器防误杀） */
  public static hasAnyInFlightTasks(): boolean {
    return Boolean(AvEnhanceSetupService.instance?.hasInFlightTasks())
  }

  public hasInFlightTasks(): boolean {
    return this.inFlightTasks.size > 0
  }

  private readonly userDataPath: string
  private readonly latestUrl: string
  private readonly fallbackLatestUrls: string[]
  private readonly allowDevLoopback: boolean
  private readonly explicitAppRegion?: 'cn' | 'intl'
  private readonly now: () => number
  private readonly engine: AvEnhanceSetupEngineAdapter
  private readonly dao: AvEnhanceSetupDaoAdapter
  private readonly fetchJson: NonNullable<AvEnhanceSetupServiceDeps['fetchJson']>
  private readonly downloadChunked: NonNullable<AvEnhanceSetupServiceDeps['downloadChunked']>
  private readonly probeModelSourceOrder?: AvEnhanceSetupServiceDeps['probeModelSourceOrder']
  private readonly extractArchive: NonNullable<AvEnhanceSetupServiceDeps['extractArchive']>
  private readonly checkDiskSpaceFn: NonNullable<AvEnhanceSetupServiceDeps['checkDiskSpaceFn']>
  private readonly reconcileIntentsFn: NonNullable<AvEnhanceSetupServiceDeps['reconcileIntentsFn']>
  private readonly atomicSwitchFn: NonNullable<AvEnhanceSetupServiceDeps['atomicSwitchFn']>
  private readonly removeDirFn: NonNullable<AvEnhanceSetupServiceDeps['removeDirFn']>
  private readonly lockManager: WemmModelsLockManager
  private readonly onStateChanged: (state: AvEnhanceModuleSetupState) => void
  private readonly uninstallFreeWaitTimeoutMs: number
  private readonly uninstallFreePollIntervalMs: number
  private readonly subscribePowerResume?: (cb: () => void) => () => void
  private readonly subscribeEngineReady?: (cb: () => void) => () => void

  private readonly inFlightTasks = new Map<AvEnhanceModuleId, Promise<AvEnhanceSetupResult>>()
  private readonly abortControllers = new Map<AvEnhanceModuleId, AbortController>()
  private readonly moduleStates = new Map<AvEnhanceModuleId, AvEnhanceModuleSetupState>()
  private readonly activeLocks = new Map<
    AvEnhanceModuleId,
    { handle: WemmLockHandle; modelsDir: string; abortController: AbortController }
  >()
  private static readonly RECONCILE_FAILURE_COOLDOWN_MS = 5_000

  private powerResumeUnsubscribe: (() => void) | null = null
  private engineReadyUnsubscribe: (() => void) | null = null
  private reconcileInFlight: Promise<void> | null = null
  private reconcilePending = false
  private lastReconcileSkippedAt = 0
  private runtimeUpdateCheckInFlight: Promise<void> | null = null
  private runtimeUpdateCheckAbortController: AbortController | null = null
  private runtimeUpdateChecked = false
  private disposed = false
  private readonly reconciledModules = new Set<AvEnhanceModuleId>()

  constructor(deps?: AvEnhanceSetupServiceDeps) {
    const devLatestOverride = deps?.latestUrl ? undefined : resolveDevLatestUrlOverride()
    this.userDataPath = deps?.userDataPath ?? resolveDefaultUserDataPath()
    this.allowDevLoopback = deps?.allowDevLoopback ?? Boolean(devLatestOverride)
    this.latestUrl = deps?.latestUrl ?? devLatestOverride ?? DEFAULT_WEMM_LATEST_URL
    this.fallbackLatestUrls =
      deps?.fallbackLatestUrls ??
      (deps?.latestUrl || devLatestOverride ? [] : [DEFAULT_WEMM_LATEST_FALLBACK_URL])
    this.explicitAppRegion = deps?.appRegion
    this.now = deps?.now ?? (() => Date.now())
    this.engine = deps?.engine ?? createDefaultEngineAdapter()
    this.dao = deps?.dao ?? createDefaultDaoAdapter()
    this.fetchJson =
      deps?.fetchJson ??
      (<T>(url: string, signal?: AbortSignal) =>
        defaultFetchJsonSafe<T>(url, signal, fetch, { allowDevLoopback: this.allowDevLoopback }))
    this.downloadChunked =
      deps?.downloadChunked ?? (opts => fileDownloadService.downloadWithFixedBlocks(opts))
    this.probeModelSourceOrder =
      deps?.probeModelSourceOrder ??
      (deps?.downloadChunked ? undefined : defaultProbeModelSourceOrder)
    this.extractArchive =
      deps?.extractArchive ??
      (async (zipPath, destDir) => {
        await extractArchiveSafe(zipPath, destDir)
      })
    this.checkDiskSpaceFn =
      deps?.checkDiskSpaceFn ??
      ((dirPath, requiredBytes) =>
        checkDiskSpace(dirPath, {
          archiveBytes: 0,
          maxUncompressedBytes: requiredBytes,
          extraBufferBytes: 0
        }))
    this.reconcileIntentsFn = deps?.reconcileIntentsFn ?? reconcileDirSwitchIntents
    this.atomicSwitchFn = deps?.atomicSwitchFn ?? atomicDirectorySwitch
    this.removeDirFn = deps?.removeDirFn ?? safeDeleteDirectory
    this.onStateChanged = deps?.onStateChanged ?? defaultBroadcastSetupState
    this.uninstallFreeWaitTimeoutMs =
      deps?.uninstallFreeWaitTimeoutMs ?? WEMM_UNINSTALL_FREE_WAIT_TIMEOUT_MS
    this.uninstallFreePollIntervalMs =
      deps?.uninstallFreePollIntervalMs ?? WEMM_UNINSTALL_FREE_POLL_INTERVAL_MS
    this.subscribePowerResume = deps?.subscribePowerResume ?? createDefaultPowerResumeSubscriber()
    this.subscribeEngineReady =
      deps?.subscribeEngineReady ??
      (deps?.engine ? undefined : createDefaultEngineReadySubscriber())

    this.lockManager = new WemmModelsLockManager({
      lockPath: path.join(this.userDataPath, 'run', 'wemm-models.lock'),
      now: this.now,
      probeProcess: deps?.probeProcess
    })

    this.initModuleStates()

    if (this.subscribePowerResume) {
      this.powerResumeUnsubscribe = this.subscribePowerResume(() => {
        void this.handlePowerResume()
      })
    }
    if (this.subscribeEngineReady) {
      this.engineReadyUnsubscribe = this.subscribeEngineReady(() => {
        void this.reconcileOnStartup({ force: true }).catch(err => {
          logger.warn(
            LogCategory.SYSTEM,
            `[AvEnhanceSetup] 引擎就绪触发静默对账失败: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        })
      })
    }
  }

  private initModuleStates(): void {
    for (const moduleId of ['av_embed', 'av_video'] as const) {
      this.moduleStates.set(moduleId, {
        moduleId,
        phase: 'idle',
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        estimatedTotalBytes: moduleId === 'av_embed' ? 1_625_513_024 : 5_322_645_088,
        speedBytesPerSec: 0,
        installState: this.dao.getInstallStateSync(toDaoModuleId(moduleId)),
        hasPendingDelete: this.dao.hasPendingDeleteSync(toDaoModuleId(moduleId)),
        updatedAtMs: this.now()
      })
    }
  }

  public static getInstance(): AvEnhanceSetupService {
    if (!AvEnhanceSetupService.instance) {
      AvEnhanceSetupService.instance = new AvEnhanceSetupService()
    }
    return AvEnhanceSetupService.instance
  }

  public dispose(): void {
    this.disposed = true
    this.reconcilePending = false
    if (this.powerResumeUnsubscribe) {
      try {
        this.powerResumeUnsubscribe()
      } catch (err) {
        logger.warn(
          LogCategory.SYSTEM,
          `[AvEnhanceSetup] 退订电源唤醒监听失败: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      } finally {
        this.powerResumeUnsubscribe = null
      }
    }
    if (this.engineReadyUnsubscribe) {
      try {
        this.engineReadyUnsubscribe()
      } catch (err) {
        logger.warn(
          LogCategory.SYSTEM,
          `[AvEnhanceSetup] 退订引擎就绪监听失败: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      } finally {
        this.engineReadyUnsubscribe = null
      }
    }
    for (const ac of this.abortControllers.values()) {
      ac.abort(new Error('ERR_CANCELLED'))
    }
    this.abortControllers.clear()
    if (this.runtimeUpdateCheckAbortController) {
      this.runtimeUpdateCheckAbortController.abort(new Error('ERR_CANCELLED'))
      this.runtimeUpdateCheckAbortController = null
    }
  }

  public hasReconciledStartup(moduleId?: AvEnhanceModuleId): boolean {
    if (moduleId) {
      return this.reconciledModules.has(moduleId) || this.inFlightTasks.has(moduleId)
    }
    return (
      (this.reconciledModules.has('av_embed') || this.inFlightTasks.has('av_embed')) &&
      (this.reconciledModules.has('av_video') || this.inFlightTasks.has('av_video'))
    )
  }

  /** Pull 接口：读取指定或全部模块安装状态（支持弹窗关闭重开无损续接，空闲态实时回读 DAO） */
  public getSetupState(moduleId: AvEnhanceModuleId): AvEnhanceModuleSetupState {
    const state = this.moduleStates.get(moduleId)!
    if (!this.inFlightTasks.has(moduleId)) {
      const daoId = toDaoModuleId(moduleId)
      state.installState = this.dao.getInstallStateSync(daoId)
      state.hasPendingDelete = this.dao.hasPendingDeleteSync(daoId)
    }
    return { ...state }
  }

  public getAllSetupStates(): Record<AvEnhanceModuleId, AvEnhanceModuleSetupState> {
    return {
      av_embed: this.getSetupState('av_embed'),
      av_video: this.getSetupState('av_video')
    }
  }

  /** 唤醒后复验全部活跃任务的 Fencing 锁与 models_dir，失锁立即中止且绝不重建 */
  public async handlePowerResume(): Promise<void> {
    for (const [moduleId, ctx] of this.activeLocks.entries()) {
      const stillOwned = await this.lockManager.verifyOwnership(ctx.handle)
      if (!stillOwned) {
        logger.warn(
          LogCategory.SYSTEM,
          `[AvEnhanceSetup] 系统休眠唤醒后检测到锁已失效 (${moduleId})，中止当前安装且绝不重建锁`
        )
        ctx.abortController.abort(new Error('ERR_LOCK_LOST'))
        continue
      }
      const profile = await this.engine.fetchWemmProfile()
      if (
        profile.ok &&
        profile.data?.modelsDir &&
        !isPathEqual(profile.data.modelsDir, ctx.modelsDir)
      ) {
        logger.warn(
          LogCategory.SYSTEM,
          `[AvEnhanceSetup] 系统唤醒后检测到模型目录变更 (${moduleId})，中止当前任务`
        )
        ctx.abortController.abort(new Error('ERR_LOCK_LOST'))
      }
    }
  }

  /** 取消在途安装任务 */
  public cancel(moduleId: AvEnhanceModuleId): boolean {
    const ac = this.abortControllers.get(moduleId)
    if (!ac) return false
    ac.abort(new Error('ERR_CANCELLED'))
    return true
  }

  /**
   * 幂等单飞安装入口：同 moduleId 并发调用共享同一 Promise
   */
  public install(moduleId: AvEnhanceModuleId): Promise<AvEnhanceSetupResult> {
    const existing = this.inFlightTasks.get(moduleId)
    if (existing) {
      return existing
    }
    const task = this.runInstallPipeline(moduleId).finally(() => {
      this.inFlightTasks.delete(moduleId)
      this.abortControllers.delete(moduleId)
      if (!AvEnhanceSetupService.hasAnyInFlightTasks()) {
        void import('../hibernation/module-hibernation-coordinator')
          .then(({ moduleHibernationCoordinator }) =>
            moduleHibernationCoordinator.scheduleIdleHibernation('analysis_suite')
          )
          .catch(() => {})
      }
    })
    this.inFlightTasks.set(moduleId, task)
    return task
  }

  /**
   * 冷启动静默对账：外部无令牌宿主或 401 仅记日志跳过，绝不强杀外部宿主
   * 单飞去重（带 force 队列防 Lost Wakeup 与 5s 失败冷却）；若数据库尚未初始化或引擎未就绪则提前返回。
   */
  public reconcileOnStartup(options?: { force?: boolean }): Promise<void> {
    if (this.disposed) {
      return Promise.resolve()
    }
    const force = Boolean(options?.force)
    if (force) {
      this.lastReconcileSkippedAt = 0
    }
    if (this.reconcileInFlight) {
      if (force) {
        this.reconcilePending = true
      }
      return this.reconcileInFlight
    }
    if (
      !force &&
      this.lastReconcileSkippedAt > 0 &&
      this.now() - this.lastReconcileSkippedAt < AvEnhanceSetupService.RECONCILE_FAILURE_COOLDOWN_MS
    ) {
      return Promise.resolve()
    }
    const run = this.runReconcileOnStartup()
      .catch(err => {
        if (!this.disposed) {
          this.lastReconcileSkippedAt = this.now()
        }
        throw err
      })
      .finally(() => {
        if (this.reconcileInFlight === run) {
          this.reconcileInFlight = null
        }
        if (!this.disposed && this.reconcilePending) {
          this.reconcilePending = false
          void this.reconcileOnStartup({ force: true }).catch(err => {
            logger.warn(
              LogCategory.SYSTEM,
              `[AvEnhanceSetup] 补跑静默对账失败: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          })
        }
      })
    this.reconcileInFlight = run
    return run
  }

  private async runReconcileOnStartup(): Promise<void> {
    if (this.disposed) {
      return
    }
    if (this.dao.isReadySync && !this.dao.isReadySync()) {
      this.lastReconcileSkippedAt = this.now()
      return
    }
    const hostRes = await this.engine.ensureManagedTokenHost({ explicit: false })
    if (this.disposed) {
      return
    }
    if (!hostRes.ok) {
      this.lastReconcileSkippedAt = this.now()
      return
    }
    const profileRes = await this.engine.fetchWemmProfile()
    if (this.disposed) {
      return
    }
    if (!profileRes.ok || !profileRes.data) {
      this.lastReconcileSkippedAt = this.now()
      return
    }
    this.lastReconcileSkippedAt = 0
    const d = profileRes.data
    const readyMap: Record<AvEnhanceModuleId, boolean> = {
      av_embed: Boolean(d.embedRuntimeReady && d.embedModelReady),
      av_video: Boolean(d.videoRuntimeReady && d.videoModelReady)
    }
    for (const moduleId of ['av_embed', 'av_video'] as const) {
      if (this.disposed) {
        return
      }
      // 若用户已在启动瞬间发起安装或卸载，严禁对账逻辑覆盖在途任务状态
      if (this.inFlightTasks.has(moduleId)) {
        continue
      }
      const daoId = toDaoModuleId(moduleId)
      // 顺带清扫上次重启前因 Windows DLL 占用残留的 pending_delete Tombstone
      if (this.dao.hasPendingDeleteSync(daoId)) {
        const paths = this.dao.getPendingDeletePathsSync(daoId)
        let allCleaned = true
        for (const p of paths) {
          if (this.disposed) {
            return
          }
          if (fs.existsSync(p)) {
            const ok = await this.removeDirFn(p)
            if (!ok) allCleaned = false
          }
        }
        if (this.disposed) {
          return
        }
        if (allCleaned) {
          this.dao.clearPendingDeleteSync(daoId)
        }
      }
      if (this.disposed || this.inFlightTasks.has(moduleId)) {
        continue
      }
      const ready = readyMap[moduleId]
      const current = this.dao.getInstallStateSync(daoId)
      if (ready && current !== 'active') {
        this.dao.activateExclusiveModuleSync(daoId)
      } else if (!ready && (current === 'active' || current === 'downloading')) {
        this.dao.updateInstallStateSync(daoId, 'not_installed')
      }
      this.reconciledModules.add(moduleId)
      const nextInstallState = this.dao.getInstallStateSync(daoId)
      const serverDirName = moduleId === 'av_embed' ? 'wemm-embed-server' : 'wemm-video-server'
      const runtimeDir = path.join(this.userDataPath, 'wemm-runtimes', serverDirName)
      const ckpt =
        nextInstallState === 'active' ? await this.readRuntimeCheckpoint(runtimeDir) : null
      this.emitState(moduleId, {
        installState: nextInstallState,
        hasPendingDelete: this.dao.hasPendingDeleteSync(daoId),
        ...(nextInstallState === 'active'
          ? { installedRuntimeVersion: ckpt?.version }
          : {
              installedRuntimeVersion: undefined,
              latestRuntimeVersion: undefined,
              runtimeUpdateAvailable: false
            })
      })
    }

    // 启动期非阻塞远端版本比对：仅在至少有一个已安装模块且本次启动尚未比对时静默拉取 latest.json
    const hasActiveModule = (['av_embed', 'av_video'] as const).some(
      id => this.dao.getInstallStateSync(toDaoModuleId(id)) === 'active'
    )
    if (!this.disposed && hasActiveModule && !this.runtimeUpdateChecked) {
      void this.checkForRuntimeUpdates(d).catch(() => {})
    }
  }

  /**
   * 启动期静默比对本地 .checkpoint.json 与远端 latest.json 版本/哈希：
   * - 单飞去重，离线或远端不可达时静默降级，绝不阻塞启动或覆盖安装状态；
   * - 发现新版本或同版本哈希变化时仅置 runtimeUpdateAvailable=true，由 UI 引导用户一键更新运行组件（模型权重自动复用）。
   */
  public checkForRuntimeUpdates(profileOverride?: WemmEngineProfileSnapshot): Promise<void> {
    if (this.disposed) {
      return Promise.resolve()
    }
    if (this.runtimeUpdateCheckInFlight) {
      return this.runtimeUpdateCheckInFlight
    }
    const run = this.runCheckForRuntimeUpdates(profileOverride).finally(() => {
      if (this.runtimeUpdateCheckInFlight === run) {
        this.runtimeUpdateCheckInFlight = null
      }
    })
    this.runtimeUpdateCheckInFlight = run
    return run
  }

  private async runCheckForRuntimeUpdates(
    profileOverride?: WemmEngineProfileSnapshot
  ): Promise<void> {
    if (this.disposed) return
    const activeModules = (['av_embed', 'av_video'] as const).filter(
      id =>
        !this.inFlightTasks.has(id) && this.dao.getInstallStateSync(toDaoModuleId(id)) === 'active'
    )
    if (activeModules.length === 0) {
      return
    }

    let profile = profileOverride
    if (!profile) {
      const profileRes = await this.engine
        .fetchWemmProfile()
        .catch(() => ({ ok: false as const, status: 0, data: undefined }))
      if (this.disposed || !profileRes.ok || !profileRes.data) {
        return
      }
      profile = profileRes.data
    }

    const urlCheckOpts = { allowDevLoopback: this.allowDevLoopback }
    const manifestCandidates = [this.latestUrl, ...this.fallbackLatestUrls].filter(
      (u, idx, arr) => Boolean(u) && arr.indexOf(u) === idx
    )
    let latest: LatestServersManifest | null = null
    for (const candidateUrl of manifestCandidates) {
      if (this.disposed) return
      if (!validateModelDownloadUrl(candidateUrl, urlCheckOpts)) continue
      const ac = new AbortController()
      this.runtimeUpdateCheckAbortController = ac
      const timer = setTimeout(() => ac.abort(), 8_000)
      try {
        const res = await this.fetchJson<LatestServersManifest>(candidateUrl, ac.signal).catch(
          () => ({
            ok: false,
            status: 0 as number,
            data: undefined as LatestServersManifest | undefined
          })
        )
        if (res.ok && res.data && typeof res.data.version === 'string' && res.data.servers) {
          latest = res.data
          break
        }
      } finally {
        clearTimeout(timer)
        if (this.runtimeUpdateCheckAbortController === ac) {
          this.runtimeUpdateCheckAbortController = null
        }
      }
    }

    if (this.disposed || !latest) {
      return
    }
    this.runtimeUpdateChecked = true

    const engineTooLow = Boolean(
      latest.minEngineVersion &&
      (!profile.engineVersion ||
        compareDottedVersion(profile.engineVersion, latest.minEngineVersion) < 0)
    )

    for (const moduleId of activeModules) {
      if (this.disposed || this.inFlightTasks.has(moduleId)) continue
      const daoId = toDaoModuleId(moduleId)
      if (this.dao.getInstallStateSync(daoId) !== 'active') continue

      const serverKey = moduleId === 'av_embed' ? 'wemm-embed-server' : 'wemm-video-server'
      const serverEntries = latest.servers?.[serverKey]
      if (!serverEntries) continue
      const selected = selectRuntimeBackend(serverEntries, profile)
      if (
        !selected ||
        selected.entry.serverApi < 1 ||
        typeof selected.entry.sha256 !== 'string' ||
        selected.entry.sha256.length === 0
      ) {
        continue
      }

      const runtimeDir = path.join(this.userDataPath, 'wemm-runtimes', serverKey)
      const ckpt = await this.readRuntimeCheckpoint(runtimeDir)
      if (
        this.disposed ||
        this.inFlightTasks.has(moduleId) ||
        this.dao.getInstallStateSync(daoId) !== 'active'
      ) {
        continue
      }

      const updateAvailable = engineTooLow
        ? false
        : !ckpt ||
          ckpt.version !== latest.version ||
          ckpt.zipSha256.toLowerCase() !== selected.entry.sha256.toLowerCase() ||
          ckpt.serverApi < selected.entry.serverApi

      this.emitState(moduleId, {
        installedRuntimeVersion: ckpt?.version,
        latestRuntimeVersion: latest.version,
        runtimeUpdateAvailable: updateAvailable
      })
    }
  }

  /**
   * 协同卸载与 Tombstone 守卫（Spec v1.11.1 §2.4）：
   * 0. 接入 inFlightTasks 单飞互斥（若同模块已有在途安装或卸载则立即返回 ERR_UNINSTALL_BUSY）；
   * 1. 等待 focusState === 'free'（超时 10s 返回 ERR_UNINSTALL_BUSY 可重试，绝不强删）；
   * 2. 持有 WemmModelsLockManager Fencing 锁后，带令牌调用 POST /api/models/delete（targetSubdir 白名单）；
   * 3. 清理运行时目录；遇 Windows DLL 占用时置 builtin_modules='not_installed' + resource_downloads='pending_delete'
   */
  public uninstall(moduleId: AvEnhanceModuleId): Promise<AvEnhanceSetupResult> {
    if (this.inFlightTasks.has(moduleId)) {
      return Promise.resolve({
        ok: false,
        moduleId,
        state: this.getSetupState(moduleId),
        errorCode: 'ERR_UNINSTALL_BUSY'
      })
    }
    const task = this.runUninstallPipeline(moduleId).finally(() => {
      this.inFlightTasks.delete(moduleId)
      if (!AvEnhanceSetupService.hasAnyInFlightTasks()) {
        void import('../hibernation/module-hibernation-coordinator')
          .then(({ moduleHibernationCoordinator }) =>
            moduleHibernationCoordinator.scheduleIdleHibernation('analysis_suite')
          )
          .catch(() => {})
      }
    })
    this.inFlightTasks.set(moduleId, task)
    return task
  }

  private async runUninstallPipeline(moduleId: AvEnhanceModuleId): Promise<AvEnhanceSetupResult> {
    const daoId = toDaoModuleId(moduleId)
    this.emitState(moduleId, { phase: 'uninstalling', errorCode: undefined })

    const hostRes = await this.engine.ensureManagedTokenHost({ explicit: true })
    if (!hostRes.ok) {
      const errCode: AvEnhanceSetupErrorCode =
        hostRes.code === 'busy_processing' ? 'ERR_ENGINE_BUSY' : 'ERR_ENGINE_START_FAILED'
      return this.failResult(moduleId, errCode)
    }

    const stopErr = await this.stopWeMMAndWaitForFree('ERR_UNINSTALL_BUSY')
    if (stopErr) {
      return this.failResult(moduleId, stopErr)
    }

    let lockHandle: WemmLockHandle | null = null
    try {
      // 先探测并短期获取 Fencing 锁以快速识别外部活跃锁（返回 ERR_LOCK_HELD）；
      // 调用 Engine POST /api/models/delete 前必须先释放锁，避免 Engine 侧再次加锁发生跨进程自死锁。
      lockHandle = await this.lockManager.acquire('download')
      if (!lockHandle) {
        return this.failResult(moduleId, 'ERR_LOCK_HELD')
      }
      await this.lockManager.release(lockHandle)
      lockHandle = null

      const targetSubdir = moduleId === 'av_embed' ? '_wemm/av_embed' : '_wemm/av_video'
      const delRes = await this.engine.deleteWeMMModels(targetSubdir)
      if (!delRes.ok) {
        const code: AvEnhanceSetupErrorCode =
          delRes.status === 409 ? 'ERR_UNINSTALL_BUSY' : 'ERR_DOWNLOAD_FAILED'
        return this.failResult(moduleId, code)
      }

      // Engine 删除模型并释放锁后，重新持锁清理运行时目录与 DAO 状态
      const runtimeDir = this.getRuntimeDir(moduleId)
      lockHandle = await this.lockManager.acquire('download')
      if (!lockHandle) {
        // 磁盘模型已物理删除：先置 not_installed 并登记未清理的 runtimeDir，防 DB 仍显示 active 的状态分裂
        this.dao.updateInstallStateSync(daoId, 'not_installed')
        if (fs.existsSync(runtimeDir)) {
          this.dao.markPendingDeleteSync(daoId, runtimeDir)
        }
        return this.failResult(moduleId, 'ERR_LOCK_HELD', {
          installState: 'not_installed',
          hasPendingDelete: this.dao.hasPendingDeleteSync(daoId),
          installedRuntimeVersion: undefined,
          latestRuntimeVersion: undefined,
          runtimeUpdateAvailable: false
        })
      }

      let lockedByOs = false
      if (fs.existsSync(runtimeDir)) {
        const deleted = await this.removeDirFn(runtimeDir)
        if (!deleted) {
          lockedByOs = true
        }
      }

      // 严禁向 builtin_modules.install_state 写入非法的 'pending_delete'
      this.dao.updateInstallStateSync(daoId, 'not_installed')
      if (lockedByOs) {
        this.dao.markPendingDeleteSync(daoId, runtimeDir)
      } else {
        this.dao.clearPendingDeleteSync(daoId)
      }

      const state = this.emitState(moduleId, {
        phase: 'idle',
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        errorCode: undefined,
        installState: 'not_installed',
        hasPendingDelete: lockedByOs,
        installedRuntimeVersion: undefined,
        latestRuntimeVersion: undefined,
        runtimeUpdateAvailable: false
      })
      return { ok: true, moduleId, state }
    } finally {
      if (lockHandle) {
        await this.lockManager.release(lockHandle)
      }
    }
  }

  /**
   * CUDA 运行时首次初始化 / 0xc0000135 崩溃回退入口：强制 logger.warn 上报缺失 DLL（严禁静默降级）
   */
  public reportCudaRuntimeCrashAndFallback(moduleId: AvEnhanceModuleId, missingDll: string): void {
    logger.warn(
      LogCategory.SYSTEM,
      `[AvEnhanceSetup] 模块 ${moduleId} 显卡加速运行环境缺失依赖 (${missingDll})，已记录诊断并将回退通用图形后端`
    )
  }

  /**
   * 协作暂停活跃 WeMM 波次 + 释放 GPU 焦点并轮询等待 focusState === 'free'。
   * 用于运行组件热切换（先下载解压再停服切换）与卸载前清理。
   */
  private async stopWeMMAndWaitForFree(
    busyErrorCode: AvEnhanceSetupErrorCode
  ): Promise<AvEnhanceSetupErrorCode | null> {
    if (this.engine.pauseActiveWeMMWave) {
      await this.engine.pauseActiveWeMMWave().catch(() => {})
    }
    if (this.engine.requestStopWeMMFocus) {
      await this.engine.requestStopWeMMFocus().catch(() => false)
    }

    const deadline = this.now() + this.uninstallFreeWaitTimeoutMs
    let retriedAuth = false
    while (this.now() <= deadline) {
      const profile = await this.engine.fetchWemmProfile()
      if (profile.status === 401 && !retriedAuth) {
        retriedAuth = true
        const retryHost = await this.engine.ensureManagedTokenHost({
          explicit: true,
          forceTakeover: true
        })
        if (!retryHost.ok) {
          return retryHost.code === 'busy_processing'
            ? 'ERR_ENGINE_BUSY'
            : 'ERR_ENGINE_START_FAILED'
        }
        if (this.engine.requestStopWeMMFocus) {
          await this.engine.requestStopWeMMFocus().catch(() => false)
        }
        continue
      }
      if (profile.ok && (!profile.data?.focusState || profile.data.focusState === 'free')) {
        return null
      }
      await new Promise<void>(r => setTimeout(r, this.uninstallFreePollIntervalMs))
    }
    return busyErrorCode
  }

  private getRuntimeDir(moduleId: AvEnhanceModuleId): string {
    const serverName = moduleId === 'av_embed' ? 'wemm-embed-server' : 'wemm-video-server'
    return path.join(this.userDataPath, 'wemm-runtimes', serverName)
  }

  private emitState(
    moduleId: AvEnhanceModuleId,
    patch: Partial<AvEnhanceModuleSetupState>
  ): AvEnhanceModuleSetupState {
    const prev = this.moduleStates.get(moduleId)!
    const next: AvEnhanceModuleSetupState = {
      ...prev,
      ...patch,
      moduleId,
      updatedAtMs: this.now()
    }
    this.moduleStates.set(moduleId, next)
    this.onStateChanged({ ...next })
    return { ...next }
  }

  private failResult(
    moduleId: AvEnhanceModuleId,
    errorCode: AvEnhanceSetupErrorCode,
    extra?: Partial<AvEnhanceModuleSetupState>
  ): AvEnhanceSetupResult {
    const state = this.emitState(moduleId, {
      phase: 'error',
      errorCode,
      ...extra
    })
    return { ok: false, moduleId, state, errorCode }
  }

  private async runInstallPipeline(moduleId: AvEnhanceModuleId): Promise<AvEnhanceSetupResult> {
    const daoId = toDaoModuleId(moduleId)
    const ac = new AbortController()
    this.abortControllers.set(moduleId, ac)

    // 记录 previousState：'downloading' 归一化为 'not_installed'，升级保留 'active'
    const rawPrevState = this.dao.getInstallStateSync(daoId)
    const previousState: ModuleInstallState =
      rawPrevState === 'downloading' ? 'not_installed' : rawPrevState

    let lockHandle: WemmLockHandle | null = null
    let stopHeartbeat: (() => void) | null = null
    let enteredDownloadingState = false
    let enteredUpgradeDownload = false
    let activeStagingDir: string | null = null

    const throwIfAborted = () => {
      if (ac.signal.aborted) {
        const reasonMsg =
          ac.signal.reason instanceof Error
            ? ac.signal.reason.message
            : String(ac.signal.reason || '')
        if (reasonMsg === 'ERR_LOCK_LOST') {
          throw new Error('ERR_LOCK_LOST')
        }
        throw new Error('ERR_CANCELLED')
      }
    }

    try {
      // 重装前检查 pending_delete：先尝试立即物理清理，成功即清除 Tombstone 放行
      if (this.dao.hasPendingDeleteSync(daoId)) {
        const paths = this.dao.getPendingDeletePathsSync(daoId)
        let allCleaned = true
        for (const p of paths) {
          if (fs.existsSync(p)) {
            const ok = await this.removeDirFn(p)
            if (!ok) allCleaned = false
          }
        }
        if (!allCleaned) {
          return this.failResult(moduleId, 'ERR_PENDING_DELETE_LOCKED', {
            hasPendingDelete: true
          })
        }
        this.dao.clearPendingDeleteSync(daoId)
      }

      // ==================== Stage 0: Engine 唤醒、令牌接管与 models_dir 守卫 ====================
      this.emitState(moduleId, {
        phase: 'waking_engine',
        progress: 0,
        errorCode: undefined,
        missingDiskBytes: undefined
      })
      if (!this.engine.isBinaryAvailable()) {
        return this.failResult(moduleId, 'ERR_ENGINE_BINARY_MISSING')
      }
      const hostRes = await this.engine.ensureManagedTokenHost({ explicit: true })
      if (!hostRes.ok) {
        const errCode: AvEnhanceSetupErrorCode =
          hostRes.code === 'busy_processing' ? 'ERR_ENGINE_BUSY' : 'ERR_ENGINE_START_FAILED'
        return this.failResult(moduleId, errCode)
      }

      let profileRes = await this.engine.fetchWemmProfile()
      if (profileRes.status === 401) {
        const retryHost = await this.engine.ensureManagedTokenHost({
          explicit: true,
          forceTakeover: true
        })
        if (!retryHost.ok) {
          return this.failResult(
            moduleId,
            retryHost.code === 'busy_processing' ? 'ERR_ENGINE_BUSY' : 'ERR_ENGINE_START_FAILED'
          )
        }
        profileRes = await this.engine.fetchWemmProfile()
      }
      if (!profileRes.ok || !profileRes.data) {
        return this.failResult(moduleId, 'ERR_ENGINE_START_FAILED')
      }
      const profile = profileRes.data
      const modelsDir = profile.modelsDir
      if (!(await validateModelsDir(modelsDir))) {
        return this.failResult(moduleId, 'ERR_MODELS_DIR_INVALID')
      }
      throwIfAborted()

      // ==================== Stage 0.5: Fencing 锁 + 先锁后扫 + 快照冻结 + 分卷预检 ====================
      this.emitState(moduleId, { phase: 'preflight' })
      lockHandle = await this.lockManager.acquire('download')
      if (!lockHandle) {
        return this.failResult(moduleId, 'ERR_LOCK_HELD')
      }
      this.activeLocks.set(moduleId, { handle: lockHandle, modelsDir, abortController: ac })
      stopHeartbeat = this.lockManager.startHeartbeat(lockHandle, () => {
        ac.abort(new Error('ERR_LOCK_LOST'))
      })

      const wemmRootDir = path.join(modelsDir, '_wemm')
      const migratingFlagPath = path.join(wemmRootDir, '.migrating')
      if (fs.existsSync(migratingFlagPath)) {
        return this.failResult(moduleId, 'ERR_MIGRATION_IN_PROGRESS')
      }

      // 拉取并校验 latest.json + modelsLock 冻结不可变快照
      const snapshot = await this.fetchAndFreezeSnapshot(moduleId, profile, ac.signal)
      const totalModelBytes = snapshot.model.files.reduce((sum, f) => sum + f.size, 0)
      const estimatedTotalBytes = snapshot.runtime.size + totalModelBytes
      this.emitState(moduleId, { estimatedTotalBytes, totalBytes: estimatedTotalBytes })

      // 先锁后扫：WAL 意图日志恢复（模型目录 + 运行时目录）+ 清理非当前快照的陈旧 staging
      const intentsDir = path.join(wemmRootDir, '.intents')
      await this.reconcileIntentsFn(intentsDir)
      await this.reconcileIntentsFn(path.join(this.userDataPath, 'wemm-runtimes', '.intents'))
      const stagingRoot = path.join(wemmRootDir, '.staging')
      const currentStagingName = `${moduleId}.${snapshot.model.digest16}`
      activeStagingDir = path.join(stagingRoot, currentStagingName)
      await this.cleanStaleStagingDirs(stagingRoot, moduleId, currentStagingName)
      throwIfAborted()

      // 分卷空间预检（扣除当前快照 staging 内已通过边车校验的字节）
      const verifiedStagingBytes = await this.computeVerifiedStagingBytes(
        activeStagingDir,
        snapshot.model.files
      )
      const remainingModelBytes = Math.max(0, totalModelBytes - verifiedStagingBytes)
      const targetModelDir = path.join(wemmRootDir, moduleId)
      const runtimeDir = this.getRuntimeDir(moduleId)
      const runtimeNeedBytes = Math.ceil(
        (snapshot.runtime.size + snapshot.runtime.unpackedSize) * 1.1
      )
      const modelNeedBytes = Math.ceil(remainingModelBytes * 1.1)

      const spaceErr = this.preflightDiskSpace(
        runtimeDir,
        runtimeNeedBytes,
        modelsDir,
        modelNeedBytes
      )
      if (spaceErr) {
        return this.failResult(moduleId, 'ERR_DISK_SPACE_INSUFFICIENT', {
          missingDiskBytes: spaceErr.missingBytes
        })
      }

      // 正式进入下载期：仅首次安装写入 'downloading'；已有本地可用组件（previousState === 'active'）的后台热更新保持 'active'，不阻断用户立即使用，直到原子切换
      if (previousState === 'active') {
        enteredUpgradeDownload = true
        this.emitState(moduleId, { installState: 'active' })
      } else {
        this.dao.updateInstallStateSync(daoId, 'downloading')
        enteredDownloadingState = true
        this.emitState(moduleId, { installState: 'downloading' })
      }

      const runtimeWeight =
        estimatedTotalBytes > 0 ? snapshot.runtime.size / estimatedTotalBytes : 0.1
      const modelWeight = 1 - runtimeWeight
      let maxReportedProgress = 0
      const reportProgress = (
        phase: 'downloading_runtime' | 'downloading_model',
        fraction: number,
        downloadedBytes: number,
        speedBytesPerSec = 0
      ) => {
        const clamped = Math.max(0, Math.min(100, Math.round(fraction * 100)))
        if (clamped > maxReportedProgress) {
          maxReportedProgress = clamped
        }
        this.emitState(moduleId, {
          phase,
          progress: maxReportedProgress,
          downloadedBytes,
          totalBytes: estimatedTotalBytes,
          speedBytesPerSec: Math.max(0, Math.round(speedBytesPerSec || 0))
        })
      }

      // ==================== Stage 1: R2 运行时下载与 Checkpoint 复用 ====================
      this.emitState(moduleId, { phase: 'downloading_runtime' })
      const runtimeMatched = await this.isRuntimeCheckpointValid(runtimeDir, snapshot)
      if (!runtimeMatched) {
        const zipDestPath = path.join(
          this.userDataPath,
          'wemm-runtimes',
          '.downloads',
          snapshot.runtime.name
        )
        const runtimeUrls = [snapshot.runtime.url]
        if (!this.allowDevLoopback) {
          const ghFallback = buildGithubReleaseRuntimeFallbackUrl(
            snapshot.version,
            snapshot.runtime.name
          )
          if (
            !runtimeUrls.includes(ghFallback) &&
            validateModelDownloadUrl(ghFallback, { allowDevLoopback: this.allowDevLoopback })
          ) {
            runtimeUrls.push(ghFallback)
          }
        }
        const runtimeRes = await this.downloadChunked({
          taskId: `wemm-runtime-${moduleId}-${snapshot.version}`,
          urls: runtimeUrls,
          destPath: zipDestPath,
          expectedBytes: snapshot.runtime.size,
          expectedSha256: snapshot.runtime.sha256,
          maxRedirects: WEMM_MAX_REDIRECTS,
          httpsOnly: !this.allowDevLoopback,
          signal: ac.signal,
          onProgress: p => {
            const ratio =
              snapshot.runtime.size > 0 ? p.receivedBytes / snapshot.runtime.size : p.percent / 100
            reportProgress('downloading_runtime', ratio * runtimeWeight, p.receivedBytes, p.speed)
          }
        })
        throwIfAborted()
        if (!runtimeRes.success) {
          throw new Error(this.classifyDownloadError(runtimeRes))
        }
        // 隔离解压至同盘临时目录后再原子切换，避免 cuda/vulkan 跨后端升级残留旧 DLL 污染目录
        const runtimeIntentsDir = path.join(this.userDataPath, 'wemm-runtimes', '.intents')
        const tmpRuntimeDir = `${runtimeDir}.tmp-${crypto.randomUUID().slice(0, 8)}`
        try {
          await this.extractArchive(zipDestPath, tmpRuntimeDir)
          await this.writeRuntimeCheckpoint(tmpRuntimeDir, snapshot)
          throwIfAborted()
          // 下载与解压已在本地完成：立即协作暂停活跃增强波次并释放 WeMM 焦点，再原子切换运行组件目录
          this.emitState(moduleId, { phase: 'committing', speedBytesPerSec: 0 })
          const stopErr = await this.stopWeMMAndWaitForFree('ERR_ENGINE_BUSY')
          if (stopErr) {
            throw new Error(stopErr)
          }
          throwIfAborted()
          await this.atomicSwitchFn(tmpRuntimeDir, runtimeDir, runtimeIntentsDir)
        } catch (extractErr) {
          await fs.promises.rm(tmpRuntimeDir, { recursive: true, force: true }).catch(() => {})
          throw extractErr
        } finally {
          await fs.promises.unlink(zipDestPath).catch(() => {})
        }
      }
      reportProgress('downloading_runtime', runtimeWeight, snapshot.runtime.size)
      throwIfAborted()

      // ==================== Stage 2: Desktop 直下三文件 GGUF + 内容寻址暂存 + WAL 提交 ====================
      // 二次核验 Fencing 锁与 models_dir
      if (!(await this.lockManager.verifyOwnership(lockHandle))) {
        throw new Error('ERR_LOCK_LOST')
      }
      this.emitState(moduleId, { phase: 'downloading_model' })
      await fs.promises.mkdir(activeStagingDir, { recursive: true })

      let completedModelBytes = 0
      for (const fileEntry of snapshot.model.files) {
        throwIfAborted()
        if (
          path.basename(fileEntry.name) !== fileEntry.name ||
          fileEntry.name.includes('/') ||
          fileEntry.name.includes('\\')
        ) {
          throw new Error('ERR_RELEASE_INVALID')
        }
        const destFilePath = path.join(activeStagingDir, fileEntry.name)
        const existingVerified = await readVerifiedSidecar(destFilePath, fileEntry.sha256)
        if (existingVerified > 0) {
          completedModelBytes += fileEntry.size
          reportProgress(
            'downloading_model',
            runtimeWeight + (completedModelBytes / Math.max(1, totalModelBytes)) * modelWeight,
            snapshot.runtime.size + completedModelBytes
          )
          continue
        }

        let candidateUrls = this.buildModelCandidateUrls(snapshot.model, fileEntry.name)
        if (!snapshot.model.modelscope && candidateUrls.length > 1 && this.probeModelSourceOrder) {
          try {
            candidateUrls = await this.probeModelSourceOrder(candidateUrls, ac.signal)
          } catch {
            // 探速失败时沿用默认顺序
          }
        }
        let downloadedOk = false
        let lastErrCode: AvEnhanceSetupErrorCode = 'ERR_DOWNLOAD_FAILED'

        for (let idx = 0; idx < candidateUrls.length; idx++) {
          const url = candidateUrls[idx]
          if (!validateModelDownloadUrl(url)) {
            throw new Error('ERR_RELEASE_INVALID')
          }
          let dlRes: VerifiedDownloadResult
          try {
            dlRes = await this.downloadChunked({
              taskId: `wemm-model-${moduleId}-${fileEntry.name}`,
              urls: [url],
              destPath: destFilePath,
              expectedBytes: fileEntry.size,
              expectedSha256: fileEntry.sha256,
              blockSize: WEMM_MODEL_DOWNLOAD_BLOCK_SIZE,
              maxRedirects: WEMM_MAX_REDIRECTS,
              httpsOnly: true,
              signal: ac.signal,
              onProgress: p => {
                const curBytes = completedModelBytes + p.receivedBytes
                reportProgress(
                  'downloading_model',
                  runtimeWeight + (curBytes / Math.max(1, totalModelBytes)) * modelWeight,
                  snapshot.runtime.size + curBytes,
                  p.speed
                )
              }
            })
          } catch (err: any) {
            throwIfAborted()
            const normalized = this.normalizeErrorCode(err)
            const errMsg = err instanceof Error ? err.message : String(err ?? '')
            const rawErrorCode = typeof err?.errorCode === 'string' ? err.errorCode : ''
            if (
              normalized === 'ERR_CANCELLED' ||
              normalized === 'ERR_LOCK_LOST' ||
              normalized === 'ERR_PROXY_AUTH_REQUIRED' ||
              rawErrorCode === 'HTTP_407' ||
              errMsg.includes('407')
            ) {
              throw normalized === 'ERR_CANCELLED' || normalized === 'ERR_LOCK_LOST'
                ? new Error(normalized)
                : new Error('ERR_PROXY_AUTH_REQUIRED')
            }
            lastErrCode = normalized
            logger.warn(
              LogCategory.SYSTEM,
              `[AvEnhanceSetup] 模型源下载抛出异常 (${lastErrCode})，尝试切换下一个候选源 (${fileEntry.name}): ${errMsg}`
            )
            continue
          }
          throwIfAborted()

          if (dlRes.success) {
            // 终验兜底 + 写入 {size, mtimeMs, sha256} 边车
            const shaCheck = await streamVerifySha256(destFilePath, fileEntry.sha256)
            if (!shaCheck.valid) {
              lastErrCode = 'ERR_CHECKSUM_MISMATCH'
              await fs.promises.unlink(destFilePath).catch(() => {})
              if (idx + 1 < candidateUrls.length) {
                logger.warn(
                  LogCategory.SYSTEM,
                  `[AvEnhanceSetup] 源校验失败，自动切换备用源重试 (${fileEntry.name})`
                )
                continue
              }
              break
            }
            await writeVerifiedSidecarAtomic(destFilePath, fileEntry.sha256)
            downloadedOk = true
            break
          }

          lastErrCode = this.classifyDownloadError(dlRes)
          // HTTP 407 代理鉴权失败立即快败，绝不盲目换源
          if (lastErrCode === 'ERR_PROXY_AUTH_REQUIRED') {
            throw new Error('ERR_PROXY_AUTH_REQUIRED')
          }
          if (idx + 1 < candidateUrls.length) {
            logger.warn(
              LogCategory.SYSTEM,
              `[AvEnhanceSetup] 首选模型源下载失败 (${lastErrCode})，自动切换备用源重试一次 (${fileEntry.name})`
            )
          }
        }

        if (!downloadedOk) {
          throw new Error(lastErrCode)
        }
        completedModelBytes += fileEntry.size
        reportProgress(
          'downloading_model',
          runtimeWeight + (completedModelBytes / Math.max(1, totalModelBytes)) * modelWeight,
          snapshot.runtime.size + completedModelBytes
        )
      }

      // 原子写入 WeMMModelManifestV1（仅含相对 basename）
      this.emitState(moduleId, { phase: 'committing', speedBytesPerSec: 0 })
      const manifest: WeMMModelManifestV1 = {
        schemaVersion: 1,
        moduleId,
        revision: snapshot.model.revision,
        digest16: snapshot.model.digest16,
        committedAt: new Date(this.now()).toISOString(),
        files: snapshot.model.files.map(f => ({
          role: f.role,
          name: f.name,
          size: f.size,
          sha256: f.sha256
        }))
      }
      const manifestPath = path.join(activeStagingDir, 'manifest.json')
      const manifestTmpPath = `${manifestPath}.tmp-${crypto.randomUUID()}`
      await fs.promises.writeFile(manifestTmpPath, JSON.stringify(manifest, null, 2), 'utf8')
      await fs.promises.rename(manifestTmpPath, manifestPath)

      // 提交前二次核验 Fencing 锁、models_dir 与 focusState === 'free'
      if (!(await this.lockManager.verifyOwnership(lockHandle))) {
        throw new Error('ERR_LOCK_LOST')
      }
      const preCommitProfile = await this.engine.fetchWemmProfile()
      if (
        preCommitProfile.ok &&
        preCommitProfile.data?.modelsDir &&
        !isPathEqual(preCommitProfile.data.modelsDir, modelsDir)
      ) {
        throw new Error('ERR_LOCK_LOST')
      }
      if (
        preCommitProfile.ok &&
        preCommitProfile.data?.focusState &&
        preCommitProfile.data.focusState !== 'free'
      ) {
        const stopErr = await this.stopWeMMAndWaitForFree('ERR_ENGINE_BUSY')
        if (stopErr) {
          throw new Error(stopErr)
        }
      }

      // WAL 整目录提交（内部调用 writeDirSwitchIntent + renameWithRetry + .trash 清理）
      await this.atomicSwitchFn(activeStagingDir, targetModelDir, intentsDir)

      // 单一真值收口：activateExclusiveModuleSync(daoId) 置 'active'
      this.dao.activateExclusiveModuleSync(daoId)
      const finalState = this.emitState(moduleId, {
        phase: 'completed',
        progress: 100,
        downloadedBytes: estimatedTotalBytes,
        totalBytes: estimatedTotalBytes,
        errorCode: undefined,
        installState: 'active',
        hasPendingDelete: false,
        installedRuntimeVersion: snapshot.version,
        latestRuntimeVersion: snapshot.version,
        runtimeUpdateAvailable: false
      })
      return { ok: true, moduleId, state: finalState }
    } catch (err: any) {
      const errCode = this.normalizeErrorCode(err)
      // 取消：清理 .part 残留（保留已校验文件与边车）并恢复 previousState
      if (errCode === 'ERR_CANCELLED') {
        if (activeStagingDir) {
          await this.cleanupPartFiles(activeStagingDir)
        }
        if (enteredDownloadingState) {
          this.dao.updateInstallStateSync(daoId, previousState)
        }
        const state = this.emitState(moduleId, {
          phase: 'idle',
          speedBytesPerSec: 0,
          errorCode: undefined,
          installState: this.dao.getInstallStateSync(daoId)
        })
        return { ok: false, moduleId, state, errorCode: 'ERR_CANCELLED' }
      }

      // 三条终态规则：
      // ② 首次安装失败置 'error'；③ 升级覆盖失败保留旧版 'active' 并写入 error_message（仅已进入下载期才回写，避免预检失败污染健康 active 行）
      if (previousState === 'active' && enteredUpgradeDownload) {
        this.dao.updateInstallStateSync(daoId, 'active', errCode)
      } else if (enteredDownloadingState) {
        this.dao.updateInstallStateSync(daoId, 'error', errCode)
      }
      return this.failResult(moduleId, errCode, {
        installState: this.dao.getInstallStateSync(daoId)
      })
    } finally {
      if (stopHeartbeat) stopHeartbeat()
      this.activeLocks.delete(moduleId)
      if (lockHandle) {
        await this.lockManager.release(lockHandle)
      }
    }
  }

  private async fetchAndFreezeSnapshot(
    moduleId: AvEnhanceModuleId,
    profile: WemmEngineProfileSnapshot,
    signal: AbortSignal
  ): Promise<SetupReleaseSnapshot> {
    const urlCheckOpts = { allowDevLoopback: this.allowDevLoopback }
    const manifestCandidates = [this.latestUrl, ...this.fallbackLatestUrls].filter(
      (u, idx, arr) => Boolean(u) && arr.indexOf(u) === idx
    )
    let latest: LatestServersManifest | null = null
    let sawProxyAuth = false

    for (let i = 0; i < manifestCandidates.length; i++) {
      const candidateUrl = manifestCandidates[i]
      if (!validateModelDownloadUrl(candidateUrl, urlCheckOpts)) {
        continue
      }
      const res = await this.fetchJson<LatestServersManifest>(candidateUrl, signal)
      if (res.ok && res.data) {
        latest = res.data
        if (i > 0) {
          logger.warn(
            LogCategory.SYSTEM,
            `[AvEnhanceSetup] 主源 latest.json 拉取失败，已自动回退备用源: ${candidateUrl}`
          )
        }
        break
      }
      if (res.status === 407) {
        sawProxyAuth = true
        break
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[AvEnhanceSetup] latest.json 拉取失败 (status=${res.status}, url=${candidateUrl})，尝试下一候选源`
      )
    }

    if (sawProxyAuth) {
      throw new Error('ERR_PROXY_AUTH_REQUIRED')
    }
    if (!latest) {
      throw new Error('ERR_RELEASE_INVALID')
    }
    if (
      latest.minEngineVersion &&
      profile.engineVersion &&
      compareDottedVersion(profile.engineVersion, latest.minEngineVersion) < 0
    ) {
      throw new Error('ERR_ENGINE_VERSION_TOO_LOW')
    }
    if (
      !latest.modelsLock?.url ||
      !latest.modelsLock?.sha256 ||
      !/wemm-models\.[0-9a-f]{8}\.lock\.json$/i.test(latest.modelsLock.url) ||
      !validateModelDownloadUrl(latest.modelsLock.url, urlCheckOpts)
    ) {
      throw new Error('ERR_RELEASE_INVALID')
    }

    const serverKey = moduleId === 'av_embed' ? 'wemm-embed-server' : 'wemm-video-server'
    const serverEntries = latest.servers?.[serverKey]
    if (!serverEntries) {
      throw new Error('ERR_RELEASE_INVALID')
    }
    const selected = selectRuntimeBackend(serverEntries, profile)
    if (
      !selected ||
      selected.entry.serverApi < 1 ||
      !validateModelDownloadUrl(selected.entry.url, urlCheckOpts)
    ) {
      throw new Error('ERR_RELEASE_INVALID')
    }

    const lockRes = await this.fetchJson<WeMMModelsLockFile>(latest.modelsLock.url, signal)
    if (!lockRes.ok || !lockRes.data || !lockRes.rawText) {
      throw new Error(lockRes.status === 407 ? 'ERR_PROXY_AUTH_REQUIRED' : 'ERR_RELEASE_INVALID')
    }
    const actualLockSha = crypto.createHash('sha256').update(lockRes.rawText, 'utf8').digest('hex')
    if (actualLockSha.toLowerCase() !== latest.modelsLock.sha256.toLowerCase()) {
      throw new Error('ERR_CHECKSUM_MISMATCH')
    }

    const modelEntry = lockRes.data.models?.[moduleId]
    if (!modelEntry || !Array.isArray(modelEntry.files) || modelEntry.files.length !== 3) {
      throw new Error('ERR_RELEASE_INVALID')
    }

    // 硬禁区校验：av_embed 严禁降级 Q4_K_M，必须严格锁定 language-Q6_K.gguf + mmproj.gguf + audio.gguf
    const fileNames = new Set(modelEntry.files.map(f => f.name))
    if (moduleId === 'av_embed') {
      if (
        !fileNames.has('language-Q6_K.gguf') ||
        !fileNames.has('mmproj.gguf') ||
        !fileNames.has('audio.gguf')
      ) {
        throw new Error('ERR_RELEASE_INVALID')
      }
    } else {
      if (
        !fileNames.has('language.gguf') ||
        !fileNames.has('mmproj.gguf') ||
        !fileNames.has('audio.gguf')
      ) {
        throw new Error('ERR_RELEASE_INVALID')
      }
    }

    const digest16 = crypto
      .createHash('sha256')
      .update(
        JSON.stringify(
          modelEntry.files.map(f => ({
            role: f.role,
            name: f.name,
            size: f.size,
            sha256: f.sha256
          }))
        )
      )
      .digest('hex')
      .slice(0, 16)

    return Object.freeze({
      version: latest.version,
      minEngineVersion: latest.minEngineVersion,
      serverApi: selected.entry.serverApi,
      runtime: Object.freeze({ ...selected.entry, backend: selected.backend }),
      model: Object.freeze({
        moduleId,
        revision: modelEntry.hf.revision,
        digest16,
        hf: modelEntry.hf,
        modelscope: modelEntry.modelscope,
        files: Object.freeze(modelEntry.files.map(f => Object.freeze({ ...f })))
      })
    })
  }

  private resolveAppRegion(): 'cn' | 'intl' {
    if (this.explicitAppRegion) return this.explicitAppRegion
    return process.env.APP_REGION === 'intl' ? 'intl' : 'cn'
  }

  private buildModelCandidateUrls(
    model: SetupReleaseSnapshot['model'],
    fileName: string
  ): string[] {
    const region = this.resolveAppRegion()
    const hfMirrorUrl = `https://hf-mirror.com/${model.hf.repo}/resolve/${model.hf.revision}/${fileName}`
    const hfOfficialUrl = `https://huggingface.co/${model.hf.repo}/resolve/${model.hf.revision}/${fileName}`
    if (!model.modelscope) {
      return region === 'cn' ? [hfMirrorUrl, hfOfficialUrl] : [hfOfficialUrl, hfMirrorUrl]
    }
    const msUrl = `https://modelscope.cn/models/${model.modelscope.repo}/resolve/${model.modelscope.revision}/${fileName}`
    return region === 'cn'
      ? [msUrl, hfMirrorUrl, hfOfficialUrl]
      : [hfOfficialUrl, msUrl, hfMirrorUrl]
  }

  private preflightDiskSpace(
    runtimeDir: string,
    runtimeNeedBytes: number,
    modelsDir: string,
    modelNeedBytes: number
  ): { missingBytes: number } | null {
    const runtimeVol = getVolumeKey(runtimeDir)
    const modelVol = getVolumeKey(modelsDir)
    if (runtimeVol === modelVol) {
      const totalNeed = runtimeNeedBytes + modelNeedBytes
      const res = this.checkDiskSpaceFn(modelsDir, totalNeed)
      if (!res.sufficient) {
        return { missingBytes: Math.max(0, totalNeed - res.availableBytes) }
      }
      return null
    }
    const rtRes = this.checkDiskSpaceFn(runtimeDir, runtimeNeedBytes)
    if (!rtRes.sufficient) {
      return { missingBytes: Math.max(0, runtimeNeedBytes - rtRes.availableBytes) }
    }
    const mRes = this.checkDiskSpaceFn(modelsDir, modelNeedBytes)
    if (!mRes.sufficient) {
      return { missingBytes: Math.max(0, modelNeedBytes - mRes.availableBytes) }
    }
    return null
  }

  private async cleanStaleStagingDirs(
    stagingRoot: string,
    moduleId: AvEnhanceModuleId,
    keepDirName: string
  ): Promise<void> {
    if (!fs.existsSync(stagingRoot)) return
    const entries = await fs.promises.readdir(stagingRoot, { withFileTypes: true }).catch(() => [])
    const prefix = `${moduleId}.`
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith(prefix) && entry.name !== keepDirName) {
        await fs.promises
          .rm(path.join(stagingRoot, entry.name), { recursive: true, force: true })
          .catch(() => {})
      }
    }
  }

  private async computeVerifiedStagingBytes(
    stagingDir: string,
    files: readonly WeMMModelManifestFileEntry[]
  ): Promise<number> {
    if (!fs.existsSync(stagingDir)) return 0
    let sum = 0
    for (const f of files) {
      sum += await readVerifiedSidecar(path.join(stagingDir, f.name), f.sha256)
    }
    return sum
  }

  private async readRuntimeCheckpoint(runtimeDir: string): Promise<RuntimeCheckpointMeta | null> {
    const ckptPath = path.join(runtimeDir, '.checkpoint.json')
    try {
      const raw = await fs.promises.readFile(ckptPath, 'utf8')
      const ckpt = JSON.parse(raw) as RuntimeCheckpointMeta
      if (!ckpt || typeof ckpt.version !== 'string' || typeof ckpt.zipSha256 !== 'string') {
        return null
      }
      return ckpt
    } catch {
      return null
    }
  }

  private async isRuntimeCheckpointValid(
    runtimeDir: string,
    snapshot: SetupReleaseSnapshot
  ): Promise<boolean> {
    const ckpt = await this.readRuntimeCheckpoint(runtimeDir)
    if (!ckpt) return false
    return (
      ckpt.zipSha256 === snapshot.runtime.sha256 &&
      ckpt.version === snapshot.version &&
      ckpt.serverApi === snapshot.serverApi &&
      ckpt.backend === snapshot.runtime.backend &&
      ckpt.unpackedSize === snapshot.runtime.unpackedSize
    )
  }

  private async writeRuntimeCheckpoint(
    runtimeDir: string,
    snapshot: SetupReleaseSnapshot
  ): Promise<void> {
    await fs.promises.mkdir(runtimeDir, { recursive: true })
    const ckptPath = path.join(runtimeDir, '.checkpoint.json')
    const tmpPath = `${ckptPath}.tmp-${crypto.randomUUID()}`
    const meta: RuntimeCheckpointMeta = {
      zipSha256: snapshot.runtime.sha256,
      version: snapshot.version,
      serverApi: snapshot.serverApi,
      backend: snapshot.runtime.backend,
      unpackedSize: snapshot.runtime.unpackedSize
    }
    await fs.promises.writeFile(tmpPath, JSON.stringify(meta, null, 2), 'utf8')
    await fs.promises.rename(tmpPath, ckptPath)
  }

  private async cleanupPartFiles(dirPath: string): Promise<void> {
    if (!fs.existsSync(dirPath)) return
    const entries = await fs.promises.readdir(dirPath).catch(() => [])
    for (const name of entries) {
      if (name.endsWith('.part') || name.endsWith('.meta.json')) {
        await fs.promises.unlink(path.join(dirPath, name)).catch(() => {})
      }
    }
  }

  private classifyDownloadError(res: VerifiedDownloadResult): AvEnhanceSetupErrorCode {
    const msg = `${res.errorCode || ''} ${res.errorMessage || ''}`
    if (msg.includes('407') || /proxy\s*auth/i.test(msg)) {
      return 'ERR_PROXY_AUTH_REQUIRED'
    }
    if (/checksum|sha256|mismatch/i.test(msg)) {
      return 'ERR_CHECKSUM_MISMATCH'
    }
    if (/abort|cancel/i.test(msg)) {
      return 'ERR_CANCELLED'
    }
    return 'ERR_DOWNLOAD_FAILED'
  }

  private normalizeErrorCode(err: unknown): AvEnhanceSetupErrorCode {
    const msg = err instanceof Error ? err.message : String(err)
    const knownCodes: AvEnhanceSetupErrorCode[] = [
      'ERR_ENGINE_BINARY_MISSING',
      'ERR_ENGINE_START_FAILED',
      'ERR_ENGINE_BUSY',
      'ERR_MODELS_DIR_INVALID',
      'ERR_MIGRATION_IN_PROGRESS',
      'ERR_LOCK_HELD',
      'ERR_LOCK_LOST',
      'ERR_RELEASE_INVALID',
      'ERR_ENGINE_VERSION_TOO_LOW',
      'ERR_DISK_SPACE_INSUFFICIENT',
      'ERR_PROXY_AUTH_REQUIRED',
      'ERR_DOWNLOAD_FAILED',
      'ERR_CHECKSUM_MISMATCH',
      'ERR_UNINSTALL_BUSY',
      'ERR_PENDING_DELETE_LOCKED',
      'ERR_CANCELLED'
    ]
    for (const code of knownCodes) {
      if (msg === code || msg.includes(code)) return code
    }
    if (/abort/i.test(msg)) return 'ERR_CANCELLED'
    if (msg.includes('407')) return 'ERR_PROXY_AUTH_REQUIRED'
    return 'ERR_DOWNLOAD_FAILED'
  }
}

/**
 * 惰性代理导出：避免模块加载期早于 SQLite 初始化即触发 AvEnhanceSetupService 实例化
 */
export const avEnhanceSetupService: AvEnhanceSetupService = new Proxy({} as AvEnhanceSetupService, {
  get(_target, prop) {
    const instance = AvEnhanceSetupService.getInstance()
    const value = (instance as any)[prop]
    return typeof value === 'function' ? value.bind(instance) : value
  }
})
