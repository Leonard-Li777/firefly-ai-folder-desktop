/**
 * 双引擎独立热更新主进程协调服务 (engine-hot-update-service.ts)
 *
 * 将 @firefly/shared 的纯状态机/看门狗控制器 (HotSwapWatchdogController / evaluateHotEngineEnvelope)
 * 与桌面主进程运行时 (AutoUpdateService / EngineBridgeService / OmniService) 完整接线：
 * - 持久化 <userData>/hot-engines/state.json（原子写 .tmp + rename）
 * - 为 EngineBridgeService / OmniService 提供热更槽位可执行文件覆盖解析
 * - 为 AutoUpdateService 提供 needsShellUpgrade / hasBrokenEngine 复合短路联动信号
 * - 通过 HotSwapWatchdogController 全事务看门狗执行停机 -> 切槽 -> 启动 -> 探活 -> 失败自动回滚基线
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { app } from 'electron'
import {
  logger,
  LogCategory,
  isTestEnvironment,
  HotSwapWatchdogController,
  MIN_HEALTHY_SURVIVAL_MS,
  checkDiskSpace,
  computeNextRetryAt,
  createDefaultEngineState,
  evaluateHotEngineEnvelope,
  reconcileOnDesktopUpgrade,
  verifyCompanionClosure,
  type EngineHotState,
  type HotEngineEnvelope,
  type HotEngineId,
  type HotEnginePlatformKey,
  type HotSwapResult,
  type HotUpdateRootState,
  type SlotRecord
} from '@firefly/shared'
import { engineSwappingCoordinator } from '../engine-bridge/engine-swapping-coordinator'

const HOT_ENVELOPE_BASE_URL = 'https://download.iocn.cn/firefly-resources/hot-engines'
const HOT_ARCHIVE_R2_BASE = 'https://download.iocn.cn/firefly-resources'
const HOT_ARCHIVE_GH_BASE =
  'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources'
const STARTUP_POLL_DELAY_MS = 45_000
const PERIODIC_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface EngineRuntimeAdapter {
  stop: () => Promise<void>
  start: () => Promise<boolean | void>
  probe: () => Promise<boolean>
  killOwnProcess?: () => Promise<void> | void
}

export interface HotUpdateCheckOutcome {
  engineId: HotEngineId
  action:
    | 'skipped_or_rejected'
    | 'needs_shell_upgrade'
    | 'revoked_to_bundled'
    | 'ready_to_swap'
    | 'swapped'
    | 'swap_failed'
    | 'fetch_error'
  reason?: string
  swapResult?: HotSwapResult
}

function getCurrentPlatformKey(): HotEnginePlatformKey {
  const key = `${process.platform}-${process.arch}`
  switch (key) {
    case 'win32-x64':
    case 'darwin-arm64':
    case 'darwin-x64':
    case 'linux-x64':
    case 'linux-arm64':
      return key
    default:
      return 'linux-x64'
  }
}

function resolveExecutableInsideSlot(engineId: HotEngineId, slotDir: string): string {
  const isWin = process.platform === 'win32'
  if (engineId === 'firefly-omni') {
    const exeName = isWin ? 'firefly-omni.exe' : 'firefly-omni'
    const direct = path.join(slotDir, exeName)
    if (fs.existsSync(direct)) return direct
    return path.join(slotDir, 'bin', exeName)
  }
  const exeName = isWin ? 'firefly-ai-engine.exe' : 'firefly-ai-engine'
  const direct = path.join(slotDir, exeName)
  if (fs.existsSync(direct)) return direct
  return path.join(slotDir, 'bin', exeName)
}

export class EngineHotUpdateService {
  private static instance: EngineHotUpdateService | null = null

  private watchdog: HotSwapWatchdogController | null = null
  private state: HotUpdateRootState
  private readonly stateFilePath: string
  private readonly slotsRootDir: string
  private readonly adapters = new Map<HotEngineId, EngineRuntimeAdapter>()
  private readonly activeExecutableOverrides = new Map<HotEngineId, string>()
  private readonly fetchEnvelopeFn: (engineId: HotEngineId) => Promise<HotEngineEnvelope>
  private readonly downloadArchiveFn: (assetName: string, destPath: string) => Promise<void>
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private periodicTimer: ReturnType<typeof setInterval> | null = null
  private readonly survivalTimers = new Map<HotEngineId, ReturnType<typeof setTimeout>>()

  public constructor(opts?: {
    stateFilePath?: string
    slotsRootDir?: string
    desktopVersion?: string
    fetchEnvelope?: (engineId: HotEngineId) => Promise<HotEngineEnvelope>
    downloadArchive?: (assetName: string, destPath: string) => Promise<void>
  }) {
    const desktopVersion = opts?.desktopVersion || this.resolveDesktopVersion()
    this.stateFilePath = opts?.stateFilePath || this.resolveDefaultStatePath()
    this.slotsRootDir = opts?.slotsRootDir || path.join(path.dirname(this.stateFilePath), 'slots')
    this.fetchEnvelopeFn = opts?.fetchEnvelope || (id => this.defaultFetchEnvelope(id))
    this.downloadArchiveFn =
      opts?.downloadArchive || ((assetName, dest) => this.defaultDownloadArchive(assetName, dest))
    this.state = this.loadState(desktopVersion)
    this.syncOverridesFromState()
  }

  public static getInstance(): EngineHotUpdateService {
    if (!EngineHotUpdateService.instance) {
      EngineHotUpdateService.instance = new EngineHotUpdateService()
    }
    return EngineHotUpdateService.instance
  }

  public static setInstanceForTesting(instance: EngineHotUpdateService | null): void {
    EngineHotUpdateService.instance = instance
  }

  private resolveDesktopVersion(): string {
    try {
      return app.getVersion()
    } catch {
      return '4.0.0'
    }
  }

  private resolveDefaultStatePath(): string {
    try {
      return path.join(app.getPath('userData'), 'hot-engines', 'state.json')
    } catch {
      return path.join(process.cwd(), '.hot-engines-state.json')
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

  private loadState(desktopAppVersion: string): HotUpdateRootState {
    if (!fs.existsSync(this.stateFilePath)) {
      return this.createDefaultRootState(desktopAppVersion)
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8')) as HotUpdateRootState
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
        `[EngineHotUpdate] 读取状态文件失败，使用默认基线状态 (${this.stateFilePath}):`,
        err
      )
    }
    return this.createDefaultRootState(desktopAppVersion)
  }

  private persistState(): void {
    try {
      const dir = path.dirname(this.stateFilePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      const tmpPath = `${this.stateFilePath}.tmp.${process.pid}`
      fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8')
      fs.renameSync(tmpPath, this.stateFilePath)
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] 持久化热更状态失败 (${this.stateFilePath}):`,
        err
      )
    }
  }

  private syncOverridesFromState(): void {
    this.activeExecutableOverrides.clear()
    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      const st = this.state.engines[engineId]
      if (
        st.activeSlot &&
        st.terminalState !== 'ROLLED_BACK' &&
        st.terminalState !== 'ERROR_ROLLBACK_FAILED' &&
        st.terminalState !== 'USING_BUNDLED'
      ) {
        const exe = resolveExecutableInsideSlot(engineId, st.activeSlot.slotDir)
        if (fs.existsSync(exe)) {
          this.activeExecutableOverrides.set(engineId, exe)
        }
      }
    }
  }

  public registerRuntimeAdapter(engineId: HotEngineId, adapter: EngineRuntimeAdapter): void {
    this.adapters.set(engineId, adapter)
  }

  /**
   * 供 EngineBridgeService / OmniService 在解析可执行文件时调用：
   * 若存在已验证且文件完好的热更激活槽位，则返回该槽位可执行文件绝对路径，否则返回 null 回落随包基线。
   */
  public getActiveExecutableOverride(engineId: HotEngineId): string | null {
    const exe = this.activeExecutableOverrides.get(engineId)
    if (!exe) return null
    if (!fs.existsSync(exe)) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] 激活槽位可执行文件已丢失，自动回落随包基线: ${exe}`
      )
      this.activeExecutableOverrides.delete(engineId)
      return null
    }
    return exe
  }

  /**
   * 供 AutoUpdateService 分平台复合短路判定 (evaluateShellShortCircuit) 消费
   */
  public getShellUpgradeFlags(): { needsShellUpgrade: boolean; hasBrokenEngine: boolean } {
    const engines = [this.state.engines['firefly-omni'], this.state.engines['firefly-ai-engine']]
    return {
      needsShellUpgrade: engines.some(e => e.needsShellUpgrade),
      hasBrokenEngine: engines.some(
        e => e.terminalState === 'ROLLED_BACK' || e.terminalState === 'ERROR_ROLLBACK_FAILED'
      )
    }
  }

  public getEngineState(engineId: HotEngineId): EngineHotState {
    return this.state.engines[engineId]
  }

  public reconcileAfterDesktopUpgrade(params: {
    newDesktopVersion: string
    bundledVersions: Record<HotEngineId, string>
    isContractCompatible?: Partial<Record<HotEngineId, boolean>>
  }): void {
    if (this.state.desktopAppVersion === params.newDesktopVersion) return
    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      reconcileOnDesktopUpgrade({
        engineState: this.state.engines[engineId],
        newBundledVersion: params.bundledVersions[engineId],
        isActiveContractCompatible: params.isContractCompatible?.[engineId] ?? true
      })
    }
    this.state.desktopAppVersion = params.newDesktopVersion
    this.syncOverridesFromState()
    this.persistState()
  }

  private async defaultFetchEnvelope(engineId: HotEngineId): Promise<HotEngineEnvelope> {
    const url = `${HOT_ENVELOPE_BASE_URL}/${engineId}.json`
    const res = await fetch(url, {
      headers: { 'Cache-Control': 'no-cache' }
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`)
    }
    return (await res.json()) as HotEngineEnvelope
  }

  /**
   * 通过 HotSwapWatchdogController 执行单引擎全事务换装与失败回滚
   */
  public async hotSwapEngine(
    engineId: HotEngineId,
    targetSlot: SlotRecord,
    opts?: {
      watchdogMs?: number
      graceMs?: number
      rollbackBudgetMs?: number
      filesInSlot?: string[]
    }
  ): Promise<HotSwapResult> {
    const adapter = this.adapters.get(engineId)
    if (!adapter) {
      throw new Error(`ERR_HOTSWAP_ADAPTER_MISSING: 未注册 ${engineId} 运行时适配器`)
    }

    if (opts?.filesInSlot) {
      const platform =
        process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
      const closure = verifyCompanionClosure({
        engineId,
        platform,
        filesInSlot: opts.filesInSlot
      })
      if (!closure.ok) {
        throw new Error(`ERR_COMPANION_CLOSURE_FAILED: ${closure.errors.join('; ')}`)
      }
    }

    const engineState = this.state.engines[engineId]
    const desktopVersion = this.resolveDesktopVersion()

    if (!this.watchdog) {
      this.watchdog = new HotSwapWatchdogController()
    }
    const result = await this.watchdog.hotSwapBinary({
      engineState,
      targetSlot,
      desktopVersion,
      opts,
      hooks: {
        enterSwapping: graceMs => {
          if (engineId === 'firefly-ai-engine') {
            void engineSwappingCoordinator.enterSwapping(Math.ceil(graceMs / 1000))
          }
        },
        exitSwapping: () => {
          if (engineId === 'firefly-ai-engine') {
            engineSwappingCoordinator.exitSwapping()
          }
        },
        stop: async () => {
          await adapter.stop()
        },
        switchSlot: async slot => {
          const exe = resolveExecutableInsideSlot(engineId, slot.slotDir)
          this.activeExecutableOverrides.set(engineId, exe)
        },
        start: async () => {
          const started = await adapter.start()
          if (started === false) {
            throw new Error(`ERR_HOTSWAP_START_FALSE: ${engineId} 启动返回 false`)
          }
        },
        probe: async () => {
          const ok = await adapter.probe()
          if (!ok) {
            throw new Error(`ERR_HOTSWAP_PROBE_FAILED: ${engineId} 探活失败`)
          }
        },
        killOwnProcess: async () => {
          if (adapter.killOwnProcess) {
            await adapter.killOwnProcess()
          } else {
            await adapter.stop()
          }
        },
        rollbackToBaseline: async () => {
          this.activeExecutableOverrides.delete(engineId)
          const restarted = await adapter.start()
          if (restarted === false) {
            throw new Error(`ERR_ROLLBACK_START_FAILED: ${engineId} 回滚随包基线启动失败`)
          }
          const ok = await adapter.probe()
          if (!ok) {
            throw new Error(`ERR_ROLLBACK_PROBE_FAILED: ${engineId} 回滚随包基线探活失败`)
          }
        }
      }
    })

    this.syncOverridesFromState()
    this.persistState()
    if (result.swapped && !isTestEnvironment()) {
      this.scheduleHealthySurvivalReset(engineId, targetSlot)
    }
    return result
  }

  private scheduleHealthySurvivalReset(engineId: HotEngineId, slot: SlotRecord): void {
    const prev = this.survivalTimers.get(engineId)
    if (prev) clearTimeout(prev)
    const timer = setTimeout(() => {
      this.survivalTimers.delete(engineId)
      const st = this.state.engines[engineId]
      if (
        st.activeSlot &&
        st.activeSlot.version === slot.version &&
        st.activeSlot.sha256 === slot.sha256 &&
        this.watchdog
      ) {
        const cleared = this.watchdog.recordHealthySurvivalOrInference({
          engineState: st,
          slot,
          elapsedHealthyMs: MIN_HEALTHY_SURVIVAL_MS
        })
        if (cleared) {
          this.persistState()
        }
      }
    }, MIN_HEALTHY_SURVIVAL_MS)
    this.survivalTimers.set(engineId, timer)
  }

  /**
   * 拉取并评估单个引擎热更新信封；如传入 prepareSlot 回调则立即执行下载换装闭环
   */
  public async checkAndApplyHotUpdate(
    engineId: HotEngineId,
    options?: {
      bundledVersion?: string
      publicKeyPem?: string
      prepareSlot?: (envelope: HotEngineEnvelope) => Promise<SlotRecord>
    }
  ): Promise<HotUpdateCheckOutcome> {
    let envelope: HotEngineEnvelope
    try {
      envelope = await this.fetchEnvelopeFn(engineId)
    } catch (err: any) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] 拉取 ${engineId} 热更信封失败: ${err?.message ?? err}`
      )
      return { engineId, action: 'fetch_error', reason: String(err?.message ?? err) }
    }

    const engineState = this.state.engines[engineId]
    const desktopVersion = this.resolveDesktopVersion()
    const evalRes = evaluateHotEngineEnvelope({
      envelope,
      engineState,
      bundledVersion: options?.bundledVersion || '0.0.0',
      desktopVersion,
      platformKey: getCurrentPlatformKey(),
      publicKeyPem: options?.publicKeyPem
    })

    if (evalRes.decision === 'reject' || evalRes.decision === 'idempotent_skip') {
      return { engineId, action: 'skipped_or_rejected', reason: evalRes.reason }
    }

    if (evalRes.decision === 'needs_shell_upgrade') {
      engineState.needsShellUpgrade = true
      this.persistState()
      logger.info(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] ${engineId} 要求更高桌面壳版本 (${evalRes.minDesktopVersion})，已标记 needsShellUpgrade=true`
      )
      return {
        engineId,
        action: 'needs_shell_upgrade',
        reason: `minDesktopVersion=${evalRes.minDesktopVersion}`
      }
    }

    if (evalRes.decision === 'revoke_active') {
      engineState.activeSlot = null
      engineState.terminalState = 'USING_BUNDLED'
      this.activeExecutableOverrides.delete(engineId)
      this.persistState()
      const adapter = this.adapters.get(engineId)
      if (adapter) {
        await adapter.stop().catch(() => {})
        await adapter.start().catch(() => {})
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] ${engineId} 命中舰队召回 (${evalRes.revokedKey})，已回退随包基线`
      )
      return { engineId, action: 'revoked_to_bundled', reason: evalRes.revokedKey }
    }

    // decision === 'accept'
    if (!options?.prepareSlot) {
      return { engineId, action: 'ready_to_swap', reason: envelope.payload.version }
    }

    const slot = await options.prepareSlot(envelope)
    const swapResult = await this.hotSwapEngine(engineId, slot)
    if (swapResult.swapped) {
      engineState.lastSeq = envelope.seq
      engineState.lastPayloadHash = evalRes.payloadHash
      engineState.needsShellUpgrade = false
      this.persistState()
      return { engineId, action: 'swapped', swapResult }
    }

    return { engineId, action: 'swap_failed', reason: swapResult.errorCode, swapResult }
  }

  private async defaultDownloadArchive(assetName: string, destPath: string): Promise<void> {
    const urls = [`${HOT_ARCHIVE_R2_BASE}/${assetName}`, `${HOT_ARCHIVE_GH_BASE}/${assetName}`]
    let lastErr: Error | null = null
    for (const url of urls) {
      try {
        const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} downloading ${url}`)
        }
        const buf = Buffer.from(await res.arrayBuffer())
        fs.mkdirSync(path.dirname(destPath), { recursive: true })
        fs.writeFileSync(destPath, buf)
        return
      } catch (err: any) {
        lastErr = err instanceof Error ? err : new Error(String(err))
      }
    }
    throw lastErr || new Error(`ERR_HOT_ARCHIVE_DOWNLOAD_FAILED: ${assetName}`)
  }

  private collectRelativeFiles(rootDir: string, currentDir: string = rootDir): string[] {
    const out: string[] = []
    for (const ent of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const full = path.join(currentDir, ent.name)
      if (ent.isDirectory()) {
        out.push(...this.collectRelativeFiles(rootDir, full))
      } else {
        out.push(path.relative(rootDir, full).replace(/\\/g, '/'))
      }
    }
    return out
  }

  private extractArchive(archivePath: string, targetDir: string): void {
    fs.rmSync(targetDir, { recursive: true, force: true })
    fs.mkdirSync(targetDir, { recursive: true })
    if (archivePath.endsWith('.zip')) {
      if (process.platform === 'win32') {
        execFileSync(
          'powershell',
          [
            '-NoProfile',
            '-Command',
            `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`
          ],
          { stdio: 'pipe' }
        )
      } else {
        execFileSync('unzip', ['-qo', archivePath, '-d', targetDir], { stdio: 'pipe' })
      }
    } else {
      execFileSync('tar', ['-xzf', archivePath, '-C', targetDir], { stdio: 'pipe' })
    }
  }

  /**
   * 默认热更槽位准备器：磁盘空间预检 -> 下载归档 -> SHA-256 硬校验 -> 解压至 slots/ -> 伴生库闭合校验
   */
  public async defaultPrepareSlot(
    engineId: HotEngineId,
    envelope: HotEngineEnvelope
  ): Promise<SlotRecord> {
    const platformKey = getCurrentPlatformKey()
    const asset = envelope.payload.platforms[platformKey]
    if (!asset || !asset.name || !asset.sha256) {
      throw new Error(`ERR_HOT_PLATFORM_ASSET_MISSING: ${engineId} 缺失平台 ${platformKey} 资产`)
    }

    const requiredBytes = Math.max(asset.uncompressedSize || asset.size * 2, 1024 * 1024) * 2
    try {
      const freeBytes = checkDiskSpace(this.slotsRootDir)
      if (freeBytes < requiredBytes) {
        throw new Error(
          `ERR_HOT_DISK_INSUFFICIENT: 可用空间 ${freeBytes} < 所需安全阈值 ${requiredBytes}`
        )
      }
    } catch (err: any) {
      if (String(err?.message || '').includes('ERR_HOT_DISK_INSUFFICIENT')) throw err
    }

    const tmpDir = path.join(this.slotsRootDir, '.tmp')
    fs.mkdirSync(tmpDir, { recursive: true })
    const archivePath = path.join(tmpDir, `${Date.now()}-${asset.name}`)
    try {
      await this.downloadArchiveFn(asset.name, archivePath)
      const actualSha = crypto
        .createHash('sha256')
        .update(fs.readFileSync(archivePath))
        .digest('hex')
        .toLowerCase()
      if (actualSha !== asset.sha256.toLowerCase()) {
        throw new Error(
          `ERR_HOT_ARCHIVE_SHA256_MISMATCH: expected ${asset.sha256}, got ${actualSha} (${asset.name})`
        )
      }

      const slotDir = path.join(
        this.slotsRootDir,
        engineId,
        `${envelope.payload.version}-${actualSha.slice(0, 8)}`
      )
      this.extractArchive(archivePath, slotDir)
      const filesInSlot = this.collectRelativeFiles(slotDir)
      const platform =
        process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
      const closure = verifyCompanionClosure({ engineId, platform, filesInSlot })
      if (!closure.ok) {
        fs.rmSync(slotDir, { recursive: true, force: true })
        throw new Error(`ERR_COMPANION_CLOSURE_FAILED: ${closure.errors.join('; ')}`)
      }

      return {
        version: envelope.payload.version,
        sha256: actualSha,
        slotDir,
        installedAt: new Date().toISOString()
      }
    } finally {
      try {
        if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath)
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  public startBackgroundPolling(): void {
    if (isTestEnvironment()) return
    if (this.startupTimer || this.periodicTimer) return
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      void this.checkAllEngines().catch(err => {
        logger.warn(LogCategory.SYSTEM, '[EngineHotUpdate] 启动首轮热更检查失败:', err)
      })
    }, STARTUP_POLL_DELAY_MS)
    this.periodicTimer = setInterval(() => {
      void this.checkAllEngines().catch(err => {
        logger.warn(LogCategory.SYSTEM, '[EngineHotUpdate] 定时热更检查失败:', err)
      })
    }, PERIODIC_POLL_INTERVAL_MS)
  }

  public stopBackgroundPolling(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer)
      this.periodicTimer = null
    }
  }

  public async checkAllEngines(options?: {
    dryCheckOnly?: boolean
  }): Promise<HotUpdateCheckOutcome[]> {
    const results: HotUpdateCheckOutcome[] = []
    const now = Date.now()
    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      const st = this.state.engines[engineId]
      if (st.nextRetryAt && now < st.nextRetryAt) {
        results.push({ engineId, action: 'skipped_or_rejected', reason: 'backoff_cooldown' })
        continue
      }
      try {
        const outcome = await this.checkAndApplyHotUpdate(engineId, {
          prepareSlot: options?.dryCheckOnly
            ? undefined
            : envelope => this.defaultPrepareSlot(engineId, envelope)
        })
        results.push(outcome)
      } catch (err: any) {
        st.consecutiveFailures += 1
        st.nextRetryAt = computeNextRetryAt(st.consecutiveFailures, now)
        this.persistState()
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineHotUpdate] ${engineId} 热更准备/换装失败，已进入退避冷却:`,
          err
        )
        results.push({
          engineId,
          action: 'swap_failed',
          reason: String(err?.message ?? err)
        })
      }
    }
    return results
  }
}

export const engineHotUpdateService: EngineHotUpdateService = new Proxy(
  {} as EngineHotUpdateService,
  {
    get(_target, prop, receiver) {
      const inst = EngineHotUpdateService.getInstance()
      const val = Reflect.get(inst, prop, receiver)
      return typeof val === 'function' ? val.bind(inst) : val
    }
  }
)
