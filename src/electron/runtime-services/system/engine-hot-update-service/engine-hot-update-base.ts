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
  COLD_START_STALE_TEMP_TTL_MS,
  DEFECTIVE_PACKAGE_TTL_MS,
  ORPHAN_STAGING_TTL_MS,
  type BaselineVerifyResult,
  type DefectivePackageRecord,
  type EngineHotUpdateServiceOptions,
  type EngineRuntimeAdapter,
  type HotUpdateCheckOutcome,
  type NegativeCacheEntry,
  type PersistedHotUpdateRootState
} from './types'
import { chmodAndRemoveRecursive, WIN_ARCHIVE_TEMP_SUFFIX_RE } from './archive-extract-safe'
import {
  getPlatformName,
  pathExists,
  renameWithAvRetry,
  resolveExecutableInsideSlot,
  verifyBaselineCompanions
} from './vcrt-and-companions'

export abstract class EngineHotUpdateBase {
  protected watchdog: HotSwapWatchdogController | null = null
  protected state: PersistedHotUpdateRootState
  protected readonly stateFilePath: string | null
  protected readonly slotsRootDir: string
  protected readonly bundledResourcesDir: string | null
  protected readonly buildIdentityPath: string | null
  protected readonly serviceDisabled: boolean
  protected readonly adapters = new Map<HotEngineId, EngineRuntimeAdapter>()
  protected readonly activeExecutableOverrides = new Map<HotEngineId, string>()
  protected readonly inFlightChecks = new Map<HotEngineId, Promise<HotUpdateCheckOutcome>>()
  protected readonly engineOperationQueues = new Map<HotEngineId, Promise<void>>()
  protected readonly inFlightVersionOps = new Map<string, Promise<unknown>>()
  protected readonly negativeCache = new Map<HotEngineId, NegativeCacheEntry>()
  protected readonly fetchEnvelopeFn: (engineId: HotEngineId) => Promise<HotEngineEnvelope>
  protected readonly downloadArchiveFn: (
    assetName: string,
    destPath: string,
    meta?: { size?: number; sha256?: string }
  ) => Promise<void>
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
      opts?.downloadArchive ||
      ((assetName, dest, meta) => this.defaultDownloadArchive(assetName, dest, meta))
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

  /**
   * 引擎启动前或外部热更入口等待启动对账完成（永不 reject）
   */
  public async waitForStartupReconcile(): Promise<void> {
    if (this.startupReconcilePromise) {
      await this.startupReconcilePromise.catch(() => {})
    }
  }

  /**
   * Per-engine 操作级串行队列（拒绝续链，保证上一任务异常不毒化后续任务；去重键含操作类型维度）
   */
  protected enqueueEngineOperation<T>(
    engineId: HotEngineId,
    op: () => Promise<T>,
    dedupTag?: string
  ): Promise<T> {
    const dedupKey = dedupTag ? `${engineId}:${dedupTag}` : null
    if (dedupKey) {
      const existing = this.inFlightVersionOps.get(dedupKey)
      if (existing) {
        return existing as Promise<T>
      }
    }

    const prev = this.engineOperationQueues.get(engineId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(op)
    this.engineOperationQueues.set(
      engineId,
      run.then(
        () => {},
        () => {}
      )
    )

    if (dedupKey) {
      this.inFlightVersionOps.set(dedupKey, run)
      const cleanup = () => {
        if (this.inFlightVersionOps.get(dedupKey) === run) {
          this.inFlightVersionOps.delete(dedupKey)
        }
      }
      run.then(cleanup, cleanup)
    }

    return run
  }

  /**
   * 网络恢复事件回调：清空瞬态/回退类进程内负缓存，允许立即重试
   */
  public clearTransientNegativeCache(engineId?: HotEngineId): void {
    if (engineId) {
      const entry = this.negativeCache.get(engineId)
      if (entry && entry.kind === 'transientFailure') {
        this.negativeCache.delete(engineId)
      }
      return
    }
    for (const [id, entry] of this.negativeCache.entries()) {
      if (entry.kind === 'transientFailure') {
        this.negativeCache.delete(id)
      }
    }
  }

  /**
   * 仅对包级确定性缺陷持久化至存活引擎级元数据（7 天 TTL，写失败仅 WARN 不阻断）
   */
  protected async recordDefectivePackage(
    engineId: HotEngineId,
    record: Omit<DefectivePackageRecord, 'recordedAt' | 'expiresAt'>,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (!this.state.defectivePackages) {
      this.state.defectivePackages = {}
    }
    const existing = (this.state.defectivePackages[engineId] ?? []).filter(r => r.expiresAt > nowMs)
    const filtered = existing.filter(
      r =>
        !(
          r.version === record.version &&
          r.platform === record.platform &&
          r.arch === record.arch &&
          r.digestOrSize === record.digestOrSize
        )
    )
    filtered.push({
      ...record,
      recordedAt: nowMs,
      expiresAt: nowMs + DEFECTIVE_PACKAGE_TTL_MS
    })
    this.state.defectivePackages[engineId] = filtered
    await this.persistState()
  }

  /**
   * 查询未过期的持久化包级确定性缺陷记录
   */
  public findActiveDefectivePackage(
    engineId: HotEngineId,
    query: { version: string; platform: string; arch: string; digestOrSize: string; nowMs?: number }
  ): DefectivePackageRecord | null {
    const nowMs = query.nowMs ?? Date.now()
    const list = this.state.defectivePackages?.[engineId] ?? []
    for (const r of list) {
      if (
        r.expiresAt > nowMs &&
        r.version === query.version &&
        r.platform === query.platform &&
        r.arch === query.arch &&
        r.digestOrSize === query.digestOrSize
      ) {
        return r
      }
    }
    return null
  }

  public getDefectivePackages(engineId: HotEngineId): DefectivePackageRecord[] {
    return [...(this.state.defectivePackages?.[engineId] ?? [])]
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

  private createDefaultRootState(desktopAppVersion: string): PersistedHotUpdateRootState {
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
      },
      defectivePackages: {}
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

  private async loadState(desktopAppVersion: string): Promise<PersistedHotUpdateRootState> {
    if (!this.stateFilePath || !(await pathExists(this.stateFilePath))) {
      return this.createDefaultRootState(desktopAppVersion)
    }
    try {
      const parsed = JSON.parse(
        await fs.promises.readFile(this.stateFilePath, 'utf8')
      ) as PersistedHotUpdateRootState
      if (parsed?.schemaVersion === 1 && parsed.engines) {
        return {
          schemaVersion: 1,
          desktopAppVersion: parsed.desktopAppVersion || desktopAppVersion,
          engines: {
            'firefly-omni': parsed.engines['firefly-omni'] || createDefaultEngineState(),
            'firefly-ai-engine': parsed.engines['firefly-ai-engine'] || createDefaultEngineState()
          },
          defectivePackages: parsed.defectivePackages || {}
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
   * 冷启动惰性 GC：
   * 1. 对 *.old-<8hex> 先执行 recover-first：若对应目标 X 缺失，则 rename(old -> X) 恢复而不删除唯一存活副本；
   * 2. 仅当 X 已存在时，才清理 mtime > 24h 的 *.tmp-* / *.old-* / *.orphan-* / *.probe-*；
   * 3. 继续清扫早于 30 分钟的孤儿 .s-* / .trash-* / .staging-* / *.fftmp-*（永不删除 activeSlot / previousSlot 与符号链接）。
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

    const oldSuffixRe = /^(.+)\.old-[0-9a-f]{8}$/

    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      const engineRoot = path.join(this.slotsRootDir, engineId)
      if (!(await pathExists(engineRoot))) continue
      try {
        const entries = await fs.promises.readdir(engineRoot, { withFileTypes: true })
        // 1) 先收集所有 *.old-<8hex> 并按 mtimeMs 降序执行 recover-first（优先恢复最新备份，避免多份备份乱序）
        const oldCandidates: Array<{
          name: string
          baseName: string
          full: string
          mtimeMs: number
        }> = []
        const otherEntries: fs.Dirent[] = []
        for (const ent of entries) {
          const full = path.join(engineRoot, ent.name)
          if (protectedDirs.has(path.resolve(full).toLowerCase())) continue
          const oldMatch = oldSuffixRe.exec(ent.name)
          if (oldMatch) {
            try {
              const st = await fs.promises.lstat(full)
              if (st.isSymbolicLink()) continue
              oldCandidates.push({
                name: ent.name,
                baseName: oldMatch[1],
                full,
                mtimeMs: st.mtimeMs
              })
            } catch {}
          } else {
            otherEntries.push(ent)
          }
        }
        oldCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
        for (const item of oldCandidates) {
          try {
            const originalPath = path.join(engineRoot, item.baseName)
            if (!(await pathExists(originalPath))) {
              await renameWithAvRetry(item.full, originalPath, this.renameFn, this.avBackoffMs)
              logger.warn(
                LogCategory.SYSTEM,
                `[EngineHotUpdate] 冷启动 recover-first 已恢复孤立备份目录: ${item.name} -> ${item.baseName}`
              )
              continue
            }
            if (nowMs - item.mtimeMs >= COLD_START_STALE_TEMP_TTL_MS) {
              await chmodAndRemoveRecursive(item.full)
            }
          } catch {}
        }

        for (const ent of otherEntries) {
          const full = path.join(engineRoot, ent.name)

          // 2) 统一临时/孤儿/探针后缀（24h TTL）
          if (WIN_ARCHIVE_TEMP_SUFFIX_RE.test(ent.name)) {
            try {
              const st = await fs.promises.lstat(full)
              if (st.isSymbolicLink()) continue
              if (nowMs - st.mtimeMs >= COLD_START_STALE_TEMP_TTL_MS) {
                await chmodAndRemoveRecursive(full)
              }
            } catch {}
            continue
          }

          // 3) 历史 .s-* / .trash-* / .staging-* / *.fftmp-*（30m TTL）
          const isOrphanCandidate =
            ent.name.startsWith('.s-') ||
            ent.name.startsWith('.trash-') ||
            ent.name.startsWith('.staging-') ||
            ent.name.includes('.fftmp-')
          if (!isOrphanCandidate) continue
          try {
            const st = await fs.promises.lstat(full)
            if (st.isSymbolicLink()) continue
            if (nowMs - st.mtimeMs >= ORPHAN_STAGING_TTL_MS) {
              await chmodAndRemoveRecursive(full)
            }
          } catch {}
        }
      } catch {}
    }
  }

  protected abstract defaultFetchEnvelope(engineId: HotEngineId): Promise<HotEngineEnvelope>
  protected abstract defaultDownloadArchive(
    assetName: string,
    destPath: string,
    meta?: { size?: number; sha256?: string }
  ): Promise<void>
  protected abstract extractArchive(archivePath: string, targetDir: string): Promise<void>
}
