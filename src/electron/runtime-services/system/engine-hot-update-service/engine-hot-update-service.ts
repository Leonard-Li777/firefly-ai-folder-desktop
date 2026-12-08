/**
 * 双引擎独立热更新 — 核心换装事务、检查拉取、槽位准备与后台轮询协调服务
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  logger,
  LogCategory,
  isTestEnvironment,
  HotSwapWatchdogController,
  MIN_HEALTHY_SURVIVAL_MS,
  checkDiskSpace,
  evaluateHotEngineEnvelope,
  verifyCompanionClosure,
  normalizeEngineVersion,
  DESKTOP_ENGINE_CONTRACT_RANGE,
  evaluateEngineCompatibility,
  type PeFileInfo,
  type HotEngineEnvelope,
  type HotEngineId,
  type HotSwapResult,
  type SlotRecord
} from '@firefly/shared'
import { engineSwappingCoordinator } from '../../engine-bridge/engine-swapping-coordinator'
import {
  CONTRACT_FAILURE_BASE_BACKOFF_MS,
  CONTRACT_FAILURE_MAX_BACKOFF_MS,
  HOT_ARCHIVE_GH_BASE,
  HOT_ARCHIVE_R2_BASE,
  HOT_ENVELOPE_BASE_URL,
  PERIODIC_POLL_INTERVAL_MS,
  STARTUP_POLL_DELAY_MS,
  TRANSIENT_FAILURE_BASE_BACKOFF_MS,
  TRANSIENT_FAILURE_MAX_BACKOFF_MS,
  type FailureKind,
  type HotUpdateCheckOutcome,
  type NegativeCacheEntry
} from './types'
import {
  collectRelativeFilesInDir,
  getCurrentPlatformKey,
  isContractFailureError,
  isTransientIoError,
  pathExists,
  readVcrtVersionsInDir,
  renameWithAvRetry,
  resolveExecutableInsideSlot,
  verifyBaselineCompanions,
  verifyEngineDownloaderVcrtInSlot
} from './vcrt-and-companions'
import { EngineHotUpdateReconcile } from './engine-hot-update-reconcile'

const execFileAsync = promisify(execFile)

export class EngineHotUpdateService extends EngineHotUpdateReconcile {
  private static instance: EngineHotUpdateService | null = null

  public static getInstance(): EngineHotUpdateService {
    if (!EngineHotUpdateService.instance) {
      EngineHotUpdateService.instance = new EngineHotUpdateService()
    }
    return EngineHotUpdateService.instance
  }

  public static setInstanceForTesting(instance: EngineHotUpdateService | null): void {
    EngineHotUpdateService.instance = instance
  }

  protected async defaultFetchEnvelope(engineId: HotEngineId): Promise<HotEngineEnvelope> {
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
      vcrtVersions?: Record<string, PeFileInfo | null>
    }
  ): Promise<HotSwapResult> {
    const adapter = this.adapters.get(engineId)
    if (!adapter) {
      throw new Error(`ERR_HOTSWAP_ADAPTER_MISSING: 未注册 ${engineId} 运行时适配器`)
    }

    await this.ensureStateLoaded()
    const targetSlotExists = Boolean(targetSlot.slotDir && (await pathExists(targetSlot.slotDir)))
    if (opts?.filesInSlot || targetSlotExists) {
      const exeDir = path.dirname(
        await resolveExecutableInsideSlot(engineId, targetSlot.slotDir, this.platformOverride)
      )
      const filesInSlot = opts?.filesInSlot ?? (await collectRelativeFilesInDir(targetSlot.slotDir))
      const vcrtVersions =
        opts?.vcrtVersions ??
        (engineId === 'firefly-omni' && this.platformOverride === 'win32'
          ? await readVcrtVersionsInDir(exeDir)
          : undefined)
      const closure = verifyCompanionClosure({
        engineId,
        platform: this.platformOverride,
        filesInSlot,
        vcrtVersions
      })
      const dlVcrtCheck =
        engineId === 'firefly-ai-engine' && targetSlotExists
          ? await verifyEngineDownloaderVcrtInSlot(targetSlot.slotDir, this.platformOverride)
          : { ok: true, errors: [] }
      if (!closure.ok || !dlVcrtCheck.ok) {
        throw new Error(
          `ERR_COMPANION_CLOSURE_FAILED: ${closure.errors.concat(dlVcrtCheck.errors).join('; ')}`
        )
      }
    }

    const engineState = this.state.engines[engineId]

    // 非运行态切槽：仅更新 activeSlot/override 并持久化，严禁静默唤醒未启用的本地引擎
    if (adapter.isRunning && !adapter.isRunning()) {
      engineState.previousSlot = engineState.activeSlot
      engineState.activeSlot = targetSlot
      engineState.consecutiveFailures = 0
      engineState.terminalState = 'idle'
      this.reconcileReady = true
      await this.syncOverridesFromState()
      await this.persistState()
      return { swapped: true, terminalState: 'idle' }
    }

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
          const exe = await resolveExecutableInsideSlot(
            engineId,
            slot.slotDir,
            this.platformOverride
          )
          this.reconcileReady = true
          this.activeExecutableOverrides.set(engineId, exe)
        },
        start: async () => {
          const started = await adapter.start()
          if (started !== true) {
            throw new Error(
              `ERR_HOTSWAP_START_FALSE: ${engineId} 启动未返回 true (${String(started)})`
            )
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
          // 回滚基线前执行只读基线自检：若随包基线亦损坏，直接置 DEGRADED_BASELINE 终态且不调用 adapter.start()
          const baselineExe = await this.baselineExeResolver(engineId)
          if (baselineExe) {
            const baselineCheck = await verifyBaselineCompanions(
              engineId,
              baselineExe,
              this.platformOverride
            )
            if (!baselineCheck.ok) {
              this.markBaselineDegraded(engineId, baselineCheck.errors.join('; '))
              throw Object.assign(
                new Error(`ERR_BASELINE_DEGRADED: ${baselineCheck.errors.join('; ')}`),
                { code: 'ERR_BASELINE_DEGRADED' as const }
              )
            }
          }
          const restarted = await adapter.start()
          if (restarted !== true) {
            throw new Error(`ERR_ROLLBACK_START_FAILED: ${engineId} 回滚随包基线启动未返回 true`)
          }
          const ok = await adapter.probe()
          if (!ok) {
            throw new Error(`ERR_ROLLBACK_PROBE_FAILED: ${engineId} 回滚随包基线探活失败`)
          }
        }
      }
    })

    this.reconcileReady = true
    await this.syncOverridesFromState()
    await this.persistState()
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

  private recordNegativeCache(
    engineId: HotEngineId,
    version: string,
    archiveSha256: string,
    kind: FailureKind,
    reason: string,
    nowMs: number = Date.now()
  ): NegativeCacheEntry {
    const prev = this.negativeCache.get(engineId)
    const sameTarget =
      prev && prev.version === version && prev.archiveSha256 === archiveSha256 && prev.kind === kind
    const failures = sameTarget ? prev.failures + 1 : 1
    const baseMs =
      kind === 'contractFailure'
        ? CONTRACT_FAILURE_BASE_BACKOFF_MS
        : TRANSIENT_FAILURE_BASE_BACKOFF_MS
    const maxMs =
      kind === 'contractFailure'
        ? CONTRACT_FAILURE_MAX_BACKOFF_MS
        : TRANSIENT_FAILURE_MAX_BACKOFF_MS
    const delay = Math.min(baseMs * Math.pow(2, failures - 1), maxMs)
    const entry: NegativeCacheEntry = {
      version,
      archiveSha256,
      kind,
      failures,
      nextRetryAt: nowMs + delay,
      reason
    }
    this.negativeCache.set(engineId, entry)
    logger.warn(
      LogCategory.SYSTEM,
      `[EngineHotUpdate] ${engineId} 记录负缓存 [${kind}] (version=${version}, failures=${failures}, retryInMs=${delay}): ${reason}`
    )
    return entry
  }

  /**
   * 拉取并评估单个引擎热更新信封（带 per-engine inFlight 单飞去重与分级负缓存）
   */
  public async checkAndApplyHotUpdate(
    engineId: HotEngineId,
    options?: {
      bundledVersion?: string | null
      publicKeyPem?: string
      manual?: boolean
      nowMs?: number
      prepareSlot?: (envelope: HotEngineEnvelope) => Promise<SlotRecord>
    }
  ): Promise<HotUpdateCheckOutcome> {
    if (this.serviceDisabled) {
      return { engineId, action: 'skipped_or_rejected', reason: 'service_disabled' }
    }
    const existing = this.inFlightChecks.get(engineId)
    if (existing) return existing

    const run = this.executeCheckAndApplyHotUpdate(engineId, options).finally(() => {
      if (this.inFlightChecks.get(engineId) === run) {
        this.inFlightChecks.delete(engineId)
      }
    })
    this.inFlightChecks.set(engineId, run)
    return run
  }

  private async executeCheckAndApplyHotUpdate(
    engineId: HotEngineId,
    options?: {
      bundledVersion?: string | null
      publicKeyPem?: string
      manual?: boolean
      nowMs?: number
      prepareSlot?: (envelope: HotEngineEnvelope) => Promise<SlotRecord>
    }
  ): Promise<HotUpdateCheckOutcome> {
    await this.ensureStateLoaded()
    const nowMs = options?.nowMs ?? Date.now()

    // 权威 bundledVersion：缺失或非法直接跳过热更，严禁回退 '0.0.0'
    const rawBundled =
      options?.bundledVersion !== undefined
        ? options.bundledVersion
        : await this.resolveBundledEngineVersion(engineId)
    const bundledVersion = normalizeEngineVersion(rawBundled)
    if (!bundledVersion) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] ${engineId} 随包 bundledVersion 缺失或非法 (${String(rawBundled)})，跳过本轮热更（严禁回退 '0.0.0'）`
      )
      return { engineId, action: 'skipped_or_rejected', reason: 'missing_bundled_version' }
    }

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

    const platformKey = getCurrentPlatformKey(this.platformOverride)
    const assetSha = envelope?.payload?.platforms?.[platformKey]?.sha256 || ''
    const envVersion = envelope?.payload?.version || ''

    // 分级负缓存判定：信封版本或归档 SHA 变化立即重置；transientFailure 支持 manual=true 绕过
    const neg = this.negativeCache.get(engineId)
    if (neg) {
      if (neg.version !== envVersion || neg.archiveSha256 !== assetSha) {
        this.negativeCache.delete(engineId)
      } else if (nowMs < neg.nextRetryAt) {
        const allowManualBypass = options?.manual === true && neg.kind === 'transientFailure'
        if (!allowManualBypass) {
          return {
            engineId,
            action: 'skipped_or_rejected',
            reason: `negative_cache_${neg.kind}`
          }
        }
      }
    }

    const engineState = this.state.engines[engineId]
    const desktopVersion = this.resolveDesktopVersion()

    // v2.5 §3.5 引擎热更信封对称兼容闸门（独立契约号空间，Fail-Closed Forward）
    const envPayloadAny = (envelope?.payload ?? {}) as unknown as Record<string, unknown>
    const engineCompat = evaluateEngineCompatibility(
      desktopVersion,
      DESKTOP_ENGINE_CONTRACT_RANGE,
      {
        version: envVersion,
        min_desktop_version: envPayloadAny.min_desktop_version as string | undefined,
        engine_contract_version: envPayloadAny.engine_contract_version as number | undefined
      }
    )
    if (!engineCompat.compatible) {
      engineState.needsShellUpgrade = true
      await this.persistState()
      this.recordNegativeCache(
        engineId,
        envVersion,
        assetSha,
        'contractFailure',
        engineCompat.code,
        nowMs
      )
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] ${engineId}@${envVersion} 被单向兼容闸门拦截 (${engineCompat.code}): ${engineCompat.reason}`
      )
      return {
        engineId,
        action: 'needs_shell_upgrade',
        reason: engineCompat.code
      }
    }

    const evalRes = evaluateHotEngineEnvelope({
      envelope,
      engineState,
      bundledVersion,
      desktopVersion,
      platformKey,
      publicKeyPem: options?.publicKeyPem
    })

    if (evalRes.decision === 'reject' || evalRes.decision === 'idempotent_skip') {
      if (evalRes.decision === 'reject' && evalRes.reason === 'invalid_signature') {
        this.recordNegativeCache(
          engineId,
          envVersion,
          assetSha,
          'contractFailure',
          'invalid_signature',
          nowMs
        )
      }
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
      if (adapter && (!adapter.isRunning || adapter.isRunning())) {
        await adapter.stop().catch(() => {})
        await adapter.start().catch(() => {})
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] ${engineId} 命中舰队召回 (${evalRes.revokedKey})，已回退随包基线`
      )
      return { engineId, action: 'revoked_to_bundled', reason: evalRes.revokedKey }
    }

    if (!options?.prepareSlot) {
      return { engineId, action: 'ready_to_swap', reason: envelope.payload.version }
    }

    let slot: SlotRecord
    try {
      slot = await options.prepareSlot(envelope)
    } catch (err: any) {
      const kind: FailureKind = isContractFailureError(err)
        ? 'contractFailure'
        : isTransientIoError(err)
          ? 'transientFailure'
          : 'contractFailure'
      this.recordNegativeCache(
        engineId,
        envVersion,
        assetSha,
        kind,
        String(err?.message ?? err),
        nowMs
      )
      throw err
    }

    const swapResult = await this.hotSwapEngine(engineId, slot)
    if (swapResult.swapped) {
      this.negativeCache.delete(engineId)
      engineState.lastSeq = envelope.seq
      engineState.lastPayloadHash = evalRes.payloadHash
      engineState.needsShellUpgrade = false
      this.persistState()
      return { engineId, action: 'swapped', swapResult }
    }

    return { engineId, action: 'swap_failed', reason: swapResult.errorCode, swapResult }
  }

  protected async defaultDownloadArchive(assetName: string, destPath: string): Promise<void> {
    const urls = [`${HOT_ARCHIVE_R2_BASE}/${assetName}`, `${HOT_ARCHIVE_GH_BASE}/${assetName}`]
    let lastErr: Error | null = null
    for (const url of urls) {
      try {
        const res = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } })
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} downloading ${url}`)
        }
        const buf = Buffer.from(await res.arrayBuffer())
        await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
        await fs.promises.writeFile(destPath, buf)
        return
      } catch (err: any) {
        lastErr = err instanceof Error ? err : new Error(String(err))
      }
    }
    throw lastErr || new Error(`ERR_HOT_ARCHIVE_DOWNLOAD_FAILED: ${assetName}`)
  }

  protected async extractArchive(archivePath: string, targetDir: string): Promise<void> {
    await fs.promises.rm(targetDir, { recursive: true, force: true })
    await fs.promises.mkdir(targetDir, { recursive: true })
    if (archivePath.endsWith('.zip')) {
      if (process.platform === 'win32') {
        await execFileAsync('powershell', [
          '-NoProfile',
          '-Command',
          `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`
        ])
      } else {
        await execFileAsync('unzip', ['-qo', archivePath, '-d', targetDir])
      }
    } else {
      await execFileAsync('tar', ['-xzf', archivePath, '-C', targetDir])
    }
  }

  private async safeRemoveStagingDir(stagingDir: string): Promise<void> {
    try {
      if (!this.slotsRootDir || !(await pathExists(stagingDir))) return
      const resolvedRoot = path.resolve(this.slotsRootDir).toLowerCase()
      const resolvedStaging = path.resolve(stagingDir).toLowerCase()
      if (!resolvedStaging.startsWith(resolvedRoot + path.sep)) return
      if ((await fs.promises.lstat(stagingDir)).isSymbolicLink()) return
      await fs.promises.rm(stagingDir, { recursive: true, force: true })
    } catch {}
  }

  /**
   * 默认热更槽位准备器（同卷短名 .s-* Staging 原子提交 + Phase 2 closure 门控 + 分级自愈 + 收养/.trash-*）
   */
  public async defaultPrepareSlot(
    engineId: HotEngineId,
    envelope: HotEngineEnvelope
  ): Promise<SlotRecord> {
    await this.ensureStateLoaded()
    const platformKey = getCurrentPlatformKey(this.platformOverride)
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
    await fs.promises.mkdir(tmpDir, { recursive: true })
    const archivePath = path.join(tmpDir, `${Date.now()}-${asset.name}`)
    const engineSlotsDir = path.join(this.slotsRootDir, engineId)
    await fs.promises.mkdir(engineSlotsDir, { recursive: true })
    const stagingDir = path.join(engineSlotsDir, `.s-${crypto.randomBytes(3).toString('hex')}`)

    try {
      await this.downloadArchiveFn(asset.name, archivePath)
      const actualSha = crypto
        .createHash('sha256')
        .update(await fs.promises.readFile(archivePath))
        .digest('hex')
        .toLowerCase()
      if (actualSha !== asset.sha256.toLowerCase()) {
        throw new Error(
          `ERR_HOT_ARCHIVE_SHA256_MISMATCH: expected ${asset.sha256}, got ${actualSha} (${asset.name})`
        )
      }

      const slotDir = path.join(
        engineSlotsDir,
        `${envelope.payload.version}-${actualSha.slice(0, 8)}`
      )

      // 1. 解压至同卷短名 Staging 目录
      await this.extractArchiveFn(archivePath, stagingDir)

      // 2. Phase 2 门控：若 payload.closure === 'self-contained'，仅 verify 不 heal
      const isSelfContained = envelope.payload.closure === 'self-contained'
      if (isSelfContained) {
        const filesInSlot = await collectRelativeFilesInDir(stagingDir)
        const exePath = await resolveExecutableInsideSlot(
          engineId,
          stagingDir,
          this.platformOverride
        )
        const vcrtVersions =
          engineId === 'firefly-omni' && this.platformOverride === 'win32'
            ? await readVcrtVersionsInDir(path.dirname(exePath))
            : undefined
        const closure = verifyCompanionClosure({
          engineId,
          platform: this.platformOverride,
          filesInSlot,
          vcrtVersions
        })
        const dlVcrtCheck =
          engineId === 'firefly-ai-engine'
            ? await verifyEngineDownloaderVcrtInSlot(stagingDir, this.platformOverride)
            : { ok: true, errors: [] }
        if (!closure.ok || !dlVcrtCheck.ok) {
          throw Object.assign(
            new Error(
              `ERR_COMPANION_CLOSURE_FAILED: ${closure.errors.concat(dlVcrtCheck.errors).join('; ')}`
            ),
            { code: 'ERR_COMPANION_CLOSURE_FAILED' as const }
          )
        }
      } else {
        const heal = await this.ensureSlotCompanionsReady(engineId, stagingDir)
        if (!heal.ok) {
          const code = heal.errorCode || 'ERR_COMPANION_CLOSURE_FAILED'
          throw Object.assign(new Error(`${code}: ${heal.errors.join('; ')}`), { code })
        }
      }

      // 3. 原子提交：目标已存在时先只读验合法性（合格直接收养复用；不合格且非活动/回滚槽先改名 .trash-*）
      if (await pathExists(slotDir)) {
        const existingFiles = await collectRelativeFilesInDir(slotDir)
        const existingExe = await resolveExecutableInsideSlot(
          engineId,
          slotDir,
          this.platformOverride
        )
        const existingVcrt =
          engineId === 'firefly-omni' && this.platformOverride === 'win32'
            ? await readVcrtVersionsInDir(path.dirname(existingExe))
            : undefined
        const existingCheck = verifyCompanionClosure({
          engineId,
          platform: this.platformOverride,
          filesInSlot: existingFiles,
          vcrtVersions: existingVcrt
        })
        const existingDlCheck =
          engineId === 'firefly-ai-engine'
            ? await verifyEngineDownloaderVcrtInSlot(slotDir, this.platformOverride)
            : { ok: true, errors: [] }
        if (existingCheck.ok && existingDlCheck.ok) {
          await this.safeRemoveStagingDir(stagingDir)
          return {
            version: envelope.payload.version,
            sha256: actualSha,
            slotDir,
            installedAt: new Date().toISOString()
          }
        }

        const st = this.state.engines[engineId]
        const resolvedTarget = path.resolve(slotDir).toLowerCase()
        const isProtected =
          (st.activeSlot && path.resolve(st.activeSlot.slotDir).toLowerCase() === resolvedTarget) ||
          (st.previousSlot &&
            path.resolve(st.previousSlot.slotDir).toLowerCase() === resolvedTarget)
        if (isProtected) {
          throw Object.assign(
            new Error(`ERR_SLOT_PROTECTED: 目标槽位正在被 activeSlot/previousSlot 引用，拒绝替换`),
            { code: 'ERR_SLOT_PROTECTED' as const }
          )
        }
        const trashDir = path.join(
          engineSlotsDir,
          `.trash-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`
        )
        await renameWithAvRetry(slotDir, trashDir, this.renameFn, this.avBackoffMs)
      }

      await renameWithAvRetry(stagingDir, slotDir, this.renameFn, this.avBackoffMs)

      return {
        version: envelope.payload.version,
        sha256: actualSha,
        slotDir,
        installedAt: new Date().toISOString()
      }
    } catch (err) {
      await this.safeRemoveStagingDir(stagingDir)
      throw err
    } finally {
      try {
        await fs.promises.unlink(archivePath)
      } catch {}
    }
  }

  public startBackgroundPolling(): void {
    if (isTestEnvironment() || this.serviceDisabled) return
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
    manual?: boolean
  }): Promise<HotUpdateCheckOutcome[]> {
    if (this.serviceDisabled) return []
    const results: HotUpdateCheckOutcome[] = []
    const now = Date.now()
    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      try {
        const outcome = await this.checkAndApplyHotUpdate(engineId, {
          manual: options?.manual,
          nowMs: now,
          prepareSlot: options?.dryCheckOnly
            ? undefined
            : envelope => this.defaultPrepareSlot(engineId, envelope)
        })
        results.push(outcome)
      } catch (err: any) {
        // 负缓存已在 checkAndApplyHotUpdate 中按 contractFailure/transientFailure 精确分级记录
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineHotUpdate] ${engineId} 热更准备/换装失败，已进入分级退避冷却:`,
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
