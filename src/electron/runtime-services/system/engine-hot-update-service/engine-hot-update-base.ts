/**
 * 双引擎独立热更新 — 基类（状态持久化、版本解析、基线自检与孤儿 Staging 清扫）
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { app } from 'electron'
import {
  logger,
  LogCategory,
  ResourceLocator,
  type HotSwapWatchdogController,
  createDefaultEngineState,
  normalizeEngineVersion,
  type EngineHotState,
  type HotEngineEnvelope,
  type HotEngineId,
  type HotUpdateRootState
} from '@firefly/shared'
import {
  AV_RENAME_BACKOFF_MS,
  ORPHAN_STAGING_TTL_MS,
  type BaselineVerifyResult,
  type EngineHotUpdateServiceOptions,
  type EngineRuntimeAdapter,
  type HotUpdateCheckOutcome,
  type NegativeCacheEntry
} from './types'
import {
  getPlatformName,
  pathExists,
  renameWithAvRetry,
  resolveExecutableInsideSlot,
  verifyBaselineCompanions
} from './vcrt-and-companions'

export abstract class EngineHotUpdateBase {
  protected watchdog: HotSwapWatchdogController | null = null
  protected state: HotUpdateRootState
  protected readonly stateFilePath: string | null
  protected readonly slotsRootDir: string
  protected readonly bundledResourcesDir: string | null
  protected readonly buildIdentityPath: string | null
  protected readonly serviceDisabled: boolean
  protected readonly adapters = new Map<HotEngineId, EngineRuntimeAdapter>()
  protected readonly activeExecutableOverrides = new Map<HotEngineId, string>()
  protected readonly inFlightChecks = new Map<HotEngineId, Promise<HotUpdateCheckOutcome>>()
  protected readonly negativeCache = new Map<HotEngineId, NegativeCacheEntry>()
  protected readonly fetchEnvelopeFn: (engineId: HotEngineId) => Promise<HotEngineEnvelope>
  protected readonly downloadArchiveFn: (assetName: string, destPath: string) => Promise<void>
  protected readonly extractArchiveFn: (
    archivePath: string,
    targetDir: string
  ) => void | Promise<void>
  protected readonly renameFn: (src: string, dst: string) => void | Promise<void>
  protected readonly avBackoffMs: readonly number[]
  protected readonly baselineExeResolver: (
    engineId: HotEngineId
  ) => string | null | Promise<string | null>
  protected readonly platformOverride: 'win32' | 'darwin' | 'linux'
  protected readonly initialDesktopVersion: string
  protected readonly skipStartupReconcileGate: boolean
  protected stateLoaded = false
  protected stateLoadPromise: Promise<void> | null = null
  protected persistChain: Promise<void> = Promise.resolve()
  protected reconcileReady = false
  protected startupReconcilePromise: Promise<void> | null = null
  protected startupTimer: ReturnType<typeof setTimeout> | null = null
  protected periodicTimer: ReturnType<typeof setInterval> | null = null
  protected readonly survivalTimers = new Map<HotEngineId, ReturnType<typeof setTimeout>>()

  public constructor(opts?: EngineHotUpdateServiceOptions) {
    const desktopVersion = opts?.desktopVersion || this.resolveDesktopVersion()
    this.initialDesktopVersion = desktopVersion
    this.skipStartupReconcileGate = opts?.skipStartupReconcileGate === true
    this.platformOverride = opts?.platform ?? getPlatformName()
    this.stateFilePath = opts?.stateFilePath ?? this.resolveDefaultStatePath()
    this.serviceDisabled = this.stateFilePath === null
    this.slotsRootDir =
      opts?.slotsRootDir ||
      (this.stateFilePath ? path.join(path.dirname(this.stateFilePath), 'slots') : '')
    this.bundledResourcesDir =
      opts?.bundledResourcesDir ?? this.resolveDefaultBundledResourcesDirPath()
    this.buildIdentityPath = opts?.buildIdentityPath ?? null
    this.fetchEnvelopeFn = opts?.fetchEnvelope || (id => this.defaultFetchEnvelope(id))
    this.downloadArchiveFn =
      opts?.downloadArchive || ((assetName, dest) => this.defaultDownloadArchive(assetName, dest))
    this.extractArchiveFn = opts?.extractArchive || ((a, d) => this.extractArchive(a, d))
    this.renameFn = opts?.renameFn || ((a, b) => fs.promises.rename(a, b))
    this.avBackoffMs = opts?.avBackoffMs ?? AV_RENAME_BACKOFF_MS
    this.baselineExeResolver =
      opts?.resolveBaselineExe || (id => this.defaultResolveBaselineExe(id))

    this.state = this.createDefaultRootState(desktopVersion)
    this.reconcileReady = this.skipStartupReconcileGate || this.serviceDisabled
    if (this.serviceDisabled) {
      this.stateLoaded = true
    }
  }


  public isDisabled(): boolean {
    return this.serviceDisabled
  }

  public isReconcileReady(): boolean {
    return this.reconcileReady
  }

  protected resolveDesktopVersion(): string {
    try {
      return app.getVersion()
    } catch {
      return '4.0.0'
    }
  }

  /**
   * 持久状态 state.json 仅允许落 userData；无法解析时严禁回退 process.cwd() 或 os.tmpdir()
   */
  private resolveDefaultStatePath(): string | null {
    try {
      const userData = app?.getPath?.('userData')
      if (typeof userData === 'string' && userData.trim()) {
        return path.join(userData.trim(), 'hot-engines', 'state.json')
      }
    } catch (err) {
      logger.error(
        LogCategory.SYSTEM,
        '[EngineHotUpdate] 无法解析 app.getPath("userData")，禁用热更新服务（严禁回退 cwd/tmp）:',
        err
      )
      return null
    }
    logger.error(
      LogCategory.SYSTEM,
      '[EngineHotUpdate] app.getPath("userData") 返回空值，禁用热更新服务（严禁回退 cwd/tmp）'
    )
    return null
  }

  private resolveDefaultBundledResourcesDirPath(): string | null {
    try {
      const base = ResourceLocator?.getBaseResourceDir?.()
      if (base) return base
    } catch {}
    return null
  }

  private async resolveBuildIdentityPathAsync(): Promise<string | null> {
    if (this.buildIdentityPath) return this.buildIdentityPath
    const candidates: string[] = []
    if (this.bundledResourcesDir) {
      candidates.push(path.join(this.bundledResourcesDir, 'configs', 'build-identity.json'))
    }
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'configs', 'build-identity.json'))
    }
    for (const c of candidates) {
      if (await pathExists(c)) return c
    }
    return candidates[0] || null
  }

  private async defaultResolveBaselineExe(engineId: HotEngineId): Promise<string | null> {
    if (!this.bundledResourcesDir) return null
    const isWin = this.platformOverride === 'win32'
    if (engineId === 'firefly-omni') {
      const exeName = isWin ? 'firefly-omni.exe' : 'firefly-omni'
      const p = path.join(this.bundledResourcesDir, 'bin', 'omni', exeName)
      return (await pathExists(p)) ? p : null
    }
    const exeName = isWin ? 'firefly-ai-engine.exe' : 'firefly-ai-engine'
    const p0 = path.join(this.bundledResourcesDir, 'bin', 'firefly-ai-engine', exeName)
    if (await pathExists(p0)) return p0
    const p1 = path.join(this.bundledResourcesDir, 'bin', exeName)
    if (await pathExists(p1)) return p1
    const p2 = path.join(this.bundledResourcesDir, exeName)
    return (await pathExists(p2)) ? p2 : null
  }

  /**
   * 权威读取随包 build-identity.json 中的 bundledEngines[engineId]，缺失或非法返回 null（严禁回退 '0.0.0'）
   */
  public async resolveBundledEngineVersion(engineId: HotEngineId): Promise<string | null> {
    const idPath = await this.resolveBuildIdentityPathAsync()
    if (!idPath || !(await pathExists(idPath))) {
      return null
    }
    try {
      const raw = JSON.parse(await fs.promises.readFile(idPath, 'utf8'))
      const ver = raw?.bundledEngines?.[engineId]
      return normalizeEngineVersion(ver)
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] 读取 build-identity.json 失败 (${idPath}):`,
        err
      )
      return null
    }
  }

  private createDefaultRootState(desktopAppVersion: string): HotUpdateRootState {
    const mk = () =>
      typeof createDefaultEngineState === 'function'
        ? createDefaultEngineState()
        : ({
            activeSlot: null,
            previousSlot: null,
            pendingSlot: null,
            lastSeq: 0,
            lastPayloadHash: null,
            consecutiveFailures: 0,
            nextRetryAt: null,
            needsShellUpgrade: false,
            bootFailuresByKey: {},
            dmlFallbackAttemptedKey: null,
            rejectedVersions: [],
            terminalState: 'Dormant'
          } as EngineHotState)
    return {
      schemaVersion: 1,
      desktopAppVersion,
      engines: {
        'firefly-omni': mk(),
        'firefly-ai-engine': mk()
      }
    }
  }

  protected async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded || this.serviceDisabled) return
    if (this.stateLoadPromise) return this.stateLoadPromise
    this.stateLoadPromise = (async () => {
      const loaded = await this.loadState(this.initialDesktopVersion)
      this.state = loaded
      this.stateLoaded = true
      const hasPersistedActiveSlot =
        Boolean(this.state.engines['firefly-omni'].activeSlot) ||
        Boolean(this.state.engines['firefly-ai-engine'].activeSlot)
      if (!this.reconcileReady && (this.skipStartupReconcileGate || !hasPersistedActiveSlot)) {
        this.reconcileReady = true
      }
      if (this.reconcileReady) {
        await this.syncOverridesFromState()
      }
    })()
    return this.stateLoadPromise
  }

  private async loadState(desktopAppVersion: string): Promise<HotUpdateRootState> {
    if (!this.stateFilePath || !(await pathExists(this.stateFilePath))) {
      return this.createDefaultRootState(desktopAppVersion)
    }
    try {
      const parsed = JSON.parse(
        await fs.promises.readFile(this.stateFilePath, 'utf8')
      ) as HotUpdateRootState
      if (parsed?.schemaVersion === 1 && parsed.engines) {
        return {
          schemaVersion: 1,
          desktopAppVersion: parsed.desktopAppVersion || desktopAppVersion,
          engines: {
            'firefly-omni': parsed.engines['firefly-omni'] || createDefaultEngineState(),
            'firefly-ai-engine': parsed.engines['firefly-ai-engine'] || createDefaultEngineState()
          }
        }
      }
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] 读取状态文件损坏，降级为无 active 默认状态 (${this.stateFilePath}):`,
        err
      )
    }
    return this.createDefaultRootState(desktopAppVersion)
  }

  protected persistState(): Promise<void> {
    if (this.serviceDisabled || !this.stateFilePath) return Promise.resolve()
    const snapshot = JSON.stringify(this.state, null, 2)
    const targetPath = this.stateFilePath
    const task = this.persistChain.then(async () => {
      const rand = crypto.randomBytes(4).toString('hex')
      const tmpPath = `${targetPath}.fftmp-${process.pid}-${rand}`
      try {
        await fs.promises.mkdir(path.dirname(targetPath), { recursive: true })
        await fs.promises.writeFile(tmpPath, snapshot, 'utf8')
        await renameWithAvRetry(tmpPath, targetPath, this.renameFn, this.avBackoffMs)
      } catch (err) {
        try {
          await fs.promises.unlink(tmpPath)
        } catch {}
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineHotUpdate] 持久化热更状态失败 (${targetPath}):`,
          err
        )
      }
    })
    this.persistChain = task.catch(() => {})
    return task
  }

  protected async syncOverridesFromState(): Promise<void> {
    this.activeExecutableOverrides.clear()
    if (!this.reconcileReady) return
    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      const st = this.state.engines[engineId]
      if (
        st.activeSlot &&
        st.terminalState !== 'ROLLED_BACK' &&
        st.terminalState !== 'ERROR_ROLLBACK_FAILED' &&
        st.terminalState !== 'DEGRADED_BASELINE' &&
        st.terminalState !== 'USING_BUNDLED'
      ) {
        const exe = await resolveExecutableInsideSlot(
          engineId,
          st.activeSlot.slotDir,
          this.platformOverride
        )
        if (await pathExists(exe)) {
          this.activeExecutableOverrides.set(engineId, exe)
        }
      }
    }
  }

  public registerRuntimeAdapter(engineId: HotEngineId, adapter: EngineRuntimeAdapter): void {
    this.adapters.set(engineId, adapter)
  }

  public getActiveExecutableOverride(engineId: HotEngineId): string | null {
    if (this.serviceDisabled || !this.reconcileReady) return null
    return this.activeExecutableOverrides.get(engineId) ?? null
  }

  public getShellUpgradeFlags(): { needsShellUpgrade: boolean; hasBrokenEngine: boolean } {
    const engines = [this.state.engines['firefly-omni'], this.state.engines['firefly-ai-engine']]
    return {
      needsShellUpgrade: engines.some(e => e.needsShellUpgrade),
      hasBrokenEngine: engines.some(
        e =>
          e.terminalState === 'ROLLED_BACK' ||
          e.terminalState === 'ERROR_ROLLBACK_FAILED' ||
          e.terminalState === 'DEGRADED_BASELINE'
      )
    }
  }

  public getEngineState(engineId: HotEngineId): EngineHotState {
    return this.state.engines[engineId]
  }

  public getNegativeCacheEntry(engineId: HotEngineId): NegativeCacheEntry | null {
    return this.negativeCache.get(engineId) ?? null
  }

  public markBaselineDegraded(engineId: HotEngineId, reason: string): void {
    const st = this.state.engines[engineId]
    st.activeSlot = null
    st.terminalState = 'DEGRADED_BASELINE'
    this.activeExecutableOverrides.delete(engineId)
    logger.error(
      LogCategory.SYSTEM,
      `[EngineHotUpdate] ${engineId} 随包基线损坏，进入 DEGRADED_BASELINE 终态（请重新安装或修复应用）: ${reason}`
    )
    this.persistState()
  }

  public isBaselineDegraded(engineId: HotEngineId): boolean {
    return this.state.engines[engineId].terminalState === 'DEGRADED_BASELINE'
  }

  public async verifyBaseline(
    engineId: HotEngineId,
    baselineExePath?: string | null
  ): Promise<BaselineVerifyResult> {
    const exe = baselineExePath ?? (await this.baselineExeResolver(engineId))
    if (!exe) {
      return {
        ok: false,
        errors: [`无法定位 ${engineId} 随包基线可执行文件`],
        baselineExePath: ''
      }
    }
    return verifyBaselineCompanions(engineId, exe, this.platformOverride)
  }

  /**
   * 启动期清扫早于 30 分钟的孤儿 .s-* / .trash-* / *.fftmp-*（永不删除 activeSlot / previousSlot）
   */
  public async cleanupOrphanStagingDirs(nowMs: number = Date.now()): Promise<void> {
    if (this.serviceDisabled || !this.slotsRootDir || !(await pathExists(this.slotsRootDir))) return
    const protectedDirs = new Set<string>()
    for (const id of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      const st = this.state.engines[id]
      if (st.activeSlot?.slotDir)
        protectedDirs.add(path.resolve(st.activeSlot.slotDir).toLowerCase())
      if (st.previousSlot?.slotDir)
        protectedDirs.add(path.resolve(st.previousSlot.slotDir).toLowerCase())
    }

    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      const engineRoot = path.join(this.slotsRootDir, engineId)
      if (!(await pathExists(engineRoot))) continue
      try {
        for (const ent of await fs.promises.readdir(engineRoot, { withFileTypes: true })) {
          const isOrphanCandidate =
            ent.name.startsWith('.s-') ||
            ent.name.startsWith('.trash-') ||
            ent.name.startsWith('.staging-') ||
            ent.name.includes('.fftmp-')
          if (!isOrphanCandidate) continue
          const full = path.join(engineRoot, ent.name)
          if (protectedDirs.has(path.resolve(full).toLowerCase())) continue
          try {
            const st = await fs.promises.lstat(full)
            if (st.isSymbolicLink()) continue
            if (nowMs - st.mtimeMs >= ORPHAN_STAGING_TTL_MS) {
              await fs.promises.rm(full, { recursive: true, force: true })
            }
          } catch {}
        }
      } catch {}
    }
  }

  protected abstract defaultFetchEnvelope(engineId: HotEngineId): Promise<HotEngineEnvelope>
  protected abstract defaultDownloadArchive(assetName: string, destPath: string): Promise<void>
  protected abstract extractArchive(archivePath: string, targetDir: string): Promise<void>
}
