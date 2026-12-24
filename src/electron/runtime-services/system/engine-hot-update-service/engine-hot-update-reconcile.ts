/**
 * 双引擎独立热更新 — 伴生自愈、启动期槽位复检与桌面升级对账层
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  logger,
  LogCategory,
  reconcileOnDesktopUpgrade,
  verifyCompanionClosure,
  detectEngineLayout,
  resolveEngineToolDir,
  compareSemver,
  normalizeEngineVersion,
  OMNI_NATIVE_RUNTIME_QUARTET,
  PE_MACHINE_AMD64,
  type PeFileInfo,
  type HotEngineId,
  type HotSwapResult,
  type SlotRecord
} from '@firefly/shared'
import type { BackgroundRepairOutcome, CompanionHydrationResult, SlotMetaRecord } from './types'
import {
  atomicCopyFileVerified,
  collectRelativeFilesInDir,
  ensureAppLocalVcrt,
  findEngineDownloaderDirsInSlot,
  hasValidCoreVcrtInDir,
  isValidJsonFile,
  pathExists,
  readPeFileInfoSafe,
  readPeMachineSafe,
  readVcrtVersionsInDir,
  resolveExecutableInsideSlot,
  verifyBaselineCompanions,
  verifyEngineDownloaderVcrtInSlot
} from './vcrt-and-companions'
import { EngineHotUpdateBase } from './engine-hot-update-base'

export const SLOT_META_FILENAME = '.slot-meta.json'

export abstract class EngineHotUpdateReconcile extends EngineHotUpdateBase {
  public abstract hotSwapEngine(
    engineId: HotEngineId,
    targetSlot: SlotRecord,
    opts?: {
      watchdogMs?: number
      graceMs?: number
      rollbackBudgetMs?: number
      filesInSlot?: string[]
      vcrtVersions?: Record<string, PeFileInfo | null>
    }
  ): Promise<HotSwapResult>

  protected abstract hotSwapEngineInternal(
    engineId: HotEngineId,
    targetSlot: SlotRecord,
    opts?: {
      watchdogMs?: number
      graceMs?: number
      rollbackBudgetMs?: number
      filesInSlot?: string[]
      vcrtVersions?: Record<string, PeFileInfo | null>
    }
  ): Promise<HotSwapResult>

  /**
   * 分级伴生自愈（永不在内部删除 slotDir）：
   * - Omni (win32): VC++ CRT 由 ensureAppLocalVcrt 补齐/单调替换；四件套仅当归档 CPU ORT 与基线 CPU ORT 的 AMD64 major.minor 相等才借用，且 DML+DirectML 不可拆
   * - Engine (跨平台): 文件级补缺 exeDir/{bin,model}，绝不覆盖已有有效文件，过滤点文件/.gitkeep，model_*.json 校验可解析
   */
  public async ensureSlotCompanionsReady(
    engineId: HotEngineId,
    slotDir: string,
    opts?: {
      bundledResourcesDir?: string
      platform?: 'win32' | 'darwin' | 'linux'
    }
  ): Promise<CompanionHydrationResult> {
    const platform = opts?.platform ?? this.platformOverride
    const bundledRoot = opts?.bundledResourcesDir ?? this.bundledResourcesDir
    const repairedFiles: string[] = []
    const errors: string[] = []

    const exePath = await resolveExecutableInsideSlot(engineId, slotDir, platform)
    if (!(await pathExists(exePath))) {
      return {
        ok: false,
        errors: [`槽位缺少主可执行文件: ${exePath}`],
        repairedFiles,
        errorCode: 'ERR_COMPANION_CLOSURE_FAILED'
      }
    }
    const exeDir = path.dirname(exePath)

    if (engineId === 'firefly-omni' && platform === 'win32') {
      const bundledOmniDir = bundledRoot ? path.join(bundledRoot, 'bin', 'omni') : ''
      if (!bundledOmniDir || !(await pathExists(bundledOmniDir))) {
        return {
          ok: false,
          errors: [`随包 Omni 基线目录不存在: ${bundledOmniDir}`],
          repairedFiles,
          errorCode: 'ERR_COMPANION_CLOSURE_FAILED'
        }
      }

      // 1. 稳定运行库：VC++ CRT 4+2 件
      const vcrtRes = await ensureAppLocalVcrt(exeDir, bundledOmniDir, {
        renameFn: this.renameFn,
        backoffMs: this.avBackoffMs
      })
      repairedFiles.push(...vcrtRes.repairedFiles)
      if (!vcrtRes.ok) {
        return {
          ok: false,
          errors: vcrtRes.errors,
          repairedFiles,
          errorCode: 'ERR_COMPANION_CLOSURE_FAILED'
        }
      }

      // 2. ABI 敏感四件套检查与有条件借用（截断/损坏的 PE 视为缺失触发自愈或阻断）
      const missingQuartet: string[] = []
      for (const dll of OMNI_NATIVE_RUNTIME_QUARTET) {
        const dllPath = path.join(exeDir, dll)
        if (!(await pathExists(dllPath))) {
          missingQuartet.push(dll)
          continue
        }
        const machine = await readPeMachineSafe(dllPath)
        if (machine !== PE_MACHINE_AMD64) {
          missingQuartet.push(dll)
        }
      }
      if (missingQuartet.length > 0) {
        // 唯一合法锚点：归档 CPU onnxruntime.dll vs 基线 CPU onnxruntime.dll
        const slotCpuOrt = await readPeFileInfoSafe(path.join(exeDir, 'onnxruntime.dll'))
        const baseCpuOrt = await readPeFileInfoSafe(path.join(bundledOmniDir, 'onnxruntime.dll'))
        if (
          !slotCpuOrt ||
          !baseCpuOrt ||
          slotCpuOrt.machine !== PE_MACHINE_AMD64 ||
          baseCpuOrt.machine !== PE_MACHINE_AMD64 ||
          slotCpuOrt.major !== baseCpuOrt.major ||
          slotCpuOrt.minor !== baseCpuOrt.minor
        ) {
          const msg = `ERR_COMPANION_ABI_MISMATCH: CPU onnxruntime.dll ABI 不匹配或不可读（slot=${slotCpuOrt?.text ?? 'null'}, baseline=${baseCpuOrt?.text ?? 'null'}），拒绝借用四件套成员 [${missingQuartet.join(', ')}]`
          return {
            ok: false,
            errors: [msg],
            repairedFiles,
            errorCode: 'ERR_COMPANION_ABI_MISMATCH'
          }
        }

        // onnxruntime_dml.dll + DirectML.dll 为不可拆配对组：缺其一时必须整对同源借用
        const toCopy = new Set<string>(missingQuartet)
        if (toCopy.has('onnxruntime_dml.dll') || toCopy.has('DirectML.dll')) {
          toCopy.add('onnxruntime_dml.dll')
          toCopy.add('DirectML.dll')
        }

        for (const dll of toCopy) {
          const srcPath = path.join(bundledOmniDir, dll)
          if (!(await pathExists(srcPath))) {
            return {
              ok: false,
              errors: [`随包基线缺少 ABI 四件套成员: ${dll}`],
              repairedFiles,
              errorCode: 'ERR_COMPANION_ABI_MISMATCH'
            }
          }
          const dstPath = path.join(exeDir, dll)
          await atomicCopyFileVerified(
            srcPath,
            dstPath,
            async tmpPath => (await readPeMachineSafe(tmpPath)) === PE_MACHINE_AMD64,
            this.renameFn,
            this.avBackoffMs
          )
          repairedFiles.push(dll)
        }
      }

      // 3. 终验全集闭包
      const filesInSlot = await collectRelativeFilesInDir(slotDir)
      const vcrtVersions = await readVcrtVersionsInDir(exeDir)
      const closure = verifyCompanionClosure({
        engineId,
        platform,
        filesInSlot,
        vcrtVersions
      })
      return {
        ok: closure.ok,
        errors: closure.errors,
        repairedFiles,
        ...(closure.ok ? {} : { errorCode: 'ERR_COMPANION_CLOSURE_FAILED' as const })
      }
    }

    if (engineId === 'firefly-ai-engine') {
      // 文件级补缺 exeDir/{bin,model}，来源遍历 build/extraResources/{bin,model} -> {bin,model}
      if (bundledRoot && (await pathExists(bundledRoot))) {
        const subDirs: Array<'bin' | 'model'> = ['bin', 'model']
        for (const sub of subDirs) {
          let srcSubDir: string | undefined
          for (const candidate of [
            path.join(bundledRoot, 'build', 'extraResources', sub),
            path.join(bundledRoot, sub)
          ]) {
            if (await pathExists(candidate)) {
              srcSubDir = candidate
              break
            }
          }
          if (!srcSubDir) continue

          const dstSubDir = path.join(exeDir, sub)
          const copyTreeMissingOnly = async (curSrc: string, curDst: string) => {
            for (const ent of await fs.promises.readdir(curSrc, { withFileTypes: true })) {
              if (ent.name.startsWith('.')) continue
              const sPath = path.join(curSrc, ent.name)
              const dPath = path.join(curDst, ent.name)
              if (ent.isDirectory()) {
                await copyTreeMissingOnly(sPath, dPath)
                continue
              }
              const isModelJson = sub === 'model' && /^model_.*\.json$/i.test(ent.name)
              if (isModelJson && !(await isValidJsonFile(sPath))) {
                continue
              }
              const alreadyExists = await pathExists(dPath)
              const existingCorrupted =
                alreadyExists &&
                ((await fs.promises.stat(dPath)).size === 0 ||
                  (isModelJson && !(await isValidJsonFile(dPath))))
              if (!alreadyExists || existingCorrupted) {
                await atomicCopyFileVerified(
                  sPath,
                  dPath,
                  async tmpPath =>
                    isModelJson
                      ? await isValidJsonFile(tmpPath)
                      : (await fs.promises.stat(tmpPath)).size > 0,
                  this.renameFn,
                  this.avBackoffMs
                )
                repairedFiles.push(path.relative(slotDir, dPath).replace(/\\/g, '/'))
              }
            }
          }
          await copyTreeMissingOnly(srcSubDir, dstSubDir)
        }
      }

      // Windows 侧对热更槽位内的 llama-model-download 显式执行 ensureAppLocalVcrt（单调升级 + 全集 CRT 校验），
      // 防止远端热更包自带旧版 <14.40 CRT 或截断 DLL 时穿透至 System32 触发 0xC0000005。
      const detectedLayoutBeforeVcrt = detectEngineLayout(slotDir, platform)
      if (platform === 'win32') {
        const downloaderDirs = detectedLayoutBeforeVcrt
          ? [resolveEngineToolDir(slotDir, detectedLayoutBeforeVcrt, 'llama-model-download')]
          : await findEngineDownloaderDirsInSlot(slotDir, exeDir)
        if (downloaderDirs.length > 0) {
          const bundledVcrtCandidates = [
            ...(this.bundledResourcesDir
              ? [path.join(this.bundledResourcesDir, 'bin', 'omni')]
              : []),
            ...(bundledRoot
              ? [
                  path.join(bundledRoot, 'bin', 'omni'),
                  path.join(
                    bundledRoot,
                    'bin',
                    'firefly-ai-engine',
                    'build',
                    'extraResources',
                    'bin',
                    'llama-model-download'
                  ),
                  path.join(bundledRoot, 'build', 'extraResources', 'bin', 'llama-model-download'),
                  path.join(bundledRoot, 'bin', 'llama-model-download')
                ]
              : [])
          ]
          let vcrtSourceDir: string | undefined
          for (const dir of bundledVcrtCandidates) {
            if (await hasValidCoreVcrtInDir(dir)) {
              vcrtSourceDir = dir
              break
            }
          }
          for (const dlDir of downloaderDirs) {
            if (!vcrtSourceDir) {
              errors.push(
                `llama-model-download 缺少合法随包 VC++ 14.40+ 运行库来源，无法水合: ${dlDir}`
              )
              continue
            }
            const vcrtRes = await ensureAppLocalVcrt(dlDir, vcrtSourceDir, {
              renameFn: this.renameFn,
              backoffMs: this.avBackoffMs
            })
            for (const f of vcrtRes.repairedFiles) {
              repairedFiles.push(path.relative(slotDir, path.join(dlDir, f)).replace(/\\/g, '/'))
            }
            if (!vcrtRes.ok) {
              errors.push(...vcrtRes.errors.map(e => `[llama-model-download] ${e}`))
            }
          }
        }
      }

      const filesInSlot = await collectRelativeFilesInDir(slotDir)
      const finalLayout = detectEngineLayout(slotDir, platform)
      const closure = verifyCompanionClosure({
        engineId,
        platform,
        filesInSlot,
        slotRoot: slotDir,
        engineLayout: finalLayout
      })
      const dlVcrtCheck =
        platform === 'win32'
          ? await verifyEngineDownloaderVcrtInSlot(slotDir, platform, finalLayout)
          : { ok: true, errors: [] }
      const allErrors = closure.errors.concat(dlVcrtCheck.errors, errors)
      return {
        ok: closure.ok && dlVcrtCheck.ok && errors.length === 0,
        errors: allErrors,
        repairedFiles,
        ...(closure.ok && dlVcrtCheck.ok && errors.length === 0
          ? {}
          : { errorCode: 'ERR_COMPANION_CLOSURE_FAILED' as const })
      }
    }

    const filesInSlot = await collectRelativeFilesInDir(slotDir)
    const closure = verifyCompanionClosure({ engineId, platform, filesInSlot })
    return {
      ok: closure.ok,
      errors: closure.errors.concat(errors),
      repairedFiles,
      ...(closure.ok ? {} : { errorCode: 'ERR_COMPANION_CLOSURE_FAILED' as const })
    }
  }

  /**
   * 校验单个槽位目录是否满足同组布局 + lstat + VC++ CRT 闭合门禁（异常安全，永不抛错）
   */
  protected async verifySlotClosureSafe(engineId: HotEngineId, slotDir: string): Promise<boolean> {
    try {
      if (!slotDir || !(await pathExists(slotDir))) return false
      const exePath = await resolveExecutableInsideSlot(engineId, slotDir, this.platformOverride)
      if (!(await pathExists(exePath))) return false
      const filesInSlot = await collectRelativeFilesInDir(slotDir)
      const vcrtVersions =
        engineId === 'firefly-omni' && this.platformOverride === 'win32'
          ? await readVcrtVersionsInDir(path.dirname(exePath))
          : undefined
      const layout =
        engineId === 'firefly-ai-engine'
          ? detectEngineLayout(slotDir, this.platformOverride)
          : undefined
      const preCheck = verifyCompanionClosure({
        engineId,
        platform: this.platformOverride,
        filesInSlot,
        vcrtVersions,
        slotRoot: slotDir,
        ...(engineId === 'firefly-ai-engine' ? { engineLayout: layout } : {})
      })
      if (!preCheck.ok) return false
      if (engineId === 'firefly-ai-engine') {
        const dlVcrtCheck = await verifyEngineDownloaderVcrtInSlot(
          slotDir,
          this.platformOverride,
          layout
        )
        if (!dlVcrtCheck.ok) return false
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * 读取槽位目录内权威元数据 .slot-meta.json（拒绝凭目录名猜版本，且强制同 platform/arch）
   */
  private async readAuthoritativeSlotMeta(slotDir: string): Promise<SlotMetaRecord | null> {
    const metaPath = path.join(slotDir, SLOT_META_FILENAME)
    try {
      const raw = JSON.parse(
        await fs.promises.readFile(metaPath, 'utf8')
      ) as Partial<SlotMetaRecord>
      const version = normalizeEngineVersion(raw?.version ?? null)
      if (!version || typeof raw?.sha256 !== 'string' || !raw.sha256) return null
      if (raw.platform !== this.platformOverride || raw.arch !== process.arch) return null
      return {
        version,
        sha256: raw.sha256,
        platform: raw.platform,
        arch: raw.arch,
        installedAt:
          typeof raw.installedAt === 'string' ? raw.installedAt : new Date().toISOString()
      }
    } catch {
      return null
    }
  }

  /**
   * 仅当当前活动槽判定失败时调用：
   * 对 {同 platform/arch 完整历史槽 ∪ 内置引擎} 逐项过同一 lstat 闭合校验，
   * 基于权威元数据用单一 semver 比较器 compareSemver 取最高版本（同版本优先内置）；
   * 无任何合格候选时返回 { kind: 'none' }，严禁沿用未验证槽位。
   */
  private async selectBestFallbackCandidate(
    engineId: HotEngineId,
    failedSlotDir: string
  ): Promise<
    | { kind: 'slot'; slot: SlotRecord; version: string }
    | { kind: 'bundled'; version: string | null }
    | { kind: 'none' }
  > {
    const failedNorm = path.resolve(failedSlotDir).toLowerCase()
    const seenDirs = new Set<string>([failedNorm])
    const candidateSlots: SlotRecord[] = []

    const st = this.state.engines[engineId]
    if (st.previousSlot?.slotDir) {
      const prevNorm = path.resolve(st.previousSlot.slotDir).toLowerCase()
      if (!seenDirs.has(prevNorm)) {
        seenDirs.add(prevNorm)
        const prevMeta = await this.readAuthoritativeSlotMeta(st.previousSlot.slotDir)
        const prevVer = prevMeta?.version ?? normalizeEngineVersion(st.previousSlot.version)
        if (prevVer) {
          candidateSlots.push({
            ...st.previousSlot,
            version: prevVer
          })
        }
      }
    }

    // 扫描同引擎槽位根目录下的历史槽位（仅采信带权威 .slot-meta.json 且同 platform/arch 的目录）
    if (this.slotsRootDir) {
      const engineRoot = path.join(this.slotsRootDir, engineId)
      if (await pathExists(engineRoot)) {
        try {
          for (const ent of await fs.promises.readdir(engineRoot, { withFileTypes: true })) {
            if (!ent.isDirectory() || ent.name.startsWith('.')) continue
            const full = path.join(engineRoot, ent.name)
            const norm = path.resolve(full).toLowerCase()
            if (seenDirs.has(norm)) continue
            const meta = await this.readAuthoritativeSlotMeta(full)
            if (!meta) continue
            seenDirs.add(norm)
            candidateSlots.push({
              version: meta.version,
              sha256: meta.sha256,
              slotDir: full,
              installedAt: meta.installedAt
            })
          }
        } catch {}
      }
    }

    type VerifiedCandidate =
      | { kind: 'slot'; slot: SlotRecord; version: string; isBundled: false }
      | { kind: 'bundled'; version: string | null; isBundled: true }

    const verified: VerifiedCandidate[] = []

    for (const slot of candidateSlots) {
      if (await this.verifySlotClosureSafe(engineId, slot.slotDir)) {
        verified.push({ kind: 'slot', slot, version: slot.version, isBundled: false })
      }
    }

    // 内置引擎同样必须过同一 lstat/伴生闭合校验
    try {
      const baselineExe = await this.baselineExeResolver(engineId)
      if (baselineExe) {
        const baseCheck = await verifyBaselineCompanions(
          engineId,
          baselineExe,
          this.platformOverride
        )
        if (baseCheck.ok) {
          const bundledVer = await this.resolveBundledEngineVersion(engineId)
          verified.push({ kind: 'bundled', version: bundledVer, isBundled: true })
        }
      }
    } catch {}

    if (verified.length === 0) {
      return { kind: 'none' }
    }

    verified.sort((a, b) => {
      if (a.version && b.version) {
        const cmp = compareSemver(b.version, a.version)
        if (cmp !== 0) return cmp
        // 同版本优先内置
        if (a.isBundled !== b.isBundled) return a.isBundled ? -1 : 1
        return 0
      }
      if (a.version && !b.version) return -1
      if (!a.version && b.version) return 1
      return a.isBundled ? -1 : 1
    })

    const winner = verified[0]
    if (winner.kind === 'slot') {
      return { kind: 'slot', slot: winner.slot, version: winner.version }
    }
    return { kind: 'bundled', version: winner.version }
  }

  /**
   * 后台离线/网络修复任务入列 engineOperationPromise：
   * 提交前比对活动指针快照，若期间已被更高版本或新活动槽覆盖，则丢弃结果并记 repair_superseded。
   */
  public enqueueBackgroundRepair(
    engineId: HotEngineId,
    repairFn: () => Promise<SlotRecord>,
    targetVersion?: string
  ): Promise<BackgroundRepairOutcome> {
    return this.enqueueEngineOperation<BackgroundRepairOutcome>(
      engineId,
      async () => {
        await this.waitForStartupReconcile()
        await this.ensureStateLoaded()
        const st = this.state.engines[engineId]
        const snapshotSlotDir = st.activeSlot?.slotDir ?? null
        const snapshotVersion = st.activeSlot?.version ?? null
        const snapshotSha = st.activeSlot?.sha256 ?? null
        const snapshotTerminal = st.terminalState

        let repairedSlot: SlotRecord
        try {
          repairedSlot = await repairFn()
        } catch (err: any) {
          logger.warn(LogCategory.SYSTEM, `[EngineHotUpdate] ${engineId} 后台修复失败:`, err)
          return {
            engineId,
            status: 'failed',
            reason: String(err?.message ?? err)
          }
        }

        // 提交前校验指针快照：若期间已被更高版本、新槽或降级决策覆盖，丢弃并记 repair_superseded
        const current = this.state.engines[engineId].activeSlot
        const currentTerminal = this.state.engines[engineId].terminalState
        const pointerChanged =
          (current?.slotDir ?? null) !== snapshotSlotDir ||
          (current?.version ?? null) !== snapshotVersion ||
          (current?.sha256 ?? null) !== snapshotSha ||
          currentTerminal !== snapshotTerminal

        if (pointerChanged) {
          logger.info(
            LogCategory.SYSTEM,
            `[EngineHotUpdate] ${engineId} 后台修复结果 (${repairedSlot.version}) 已被当前活动槽 (${current?.version ?? 'none'}/${currentTerminal}) 覆盖，丢弃提交 (repair_superseded)`
          )
          return {
            engineId,
            status: 'repair_superseded',
            reason: 'repair_superseded',
            slot: repairedSlot
          }
        }

        const swapRes = await this.hotSwapEngineInternal(engineId, repairedSlot)
        if (!swapRes.swapped) {
          return {
            engineId,
            status: 'failed',
            reason: swapRes.errorCode || 'swap_failed',
            slot: repairedSlot
          }
        }
        return {
          engineId,
          status: 'repaired',
          slot: repairedSlot
        }
      },
      targetVersion ? `repair:${targetVersion}` : undefined
    )
  }

  /**
   * 异步旧槽复检与运行态对齐闭环（永远 resolve，内部统一 try/catch）：
   * - 复检期间 getActiveExecutableOverride() 恒返 null，杜绝坏槽抢跑
   * - 仅当当前活动槽判定失败时，对 {同 platform/arch 完整历史槽 ∪ 内置引擎} 逐项过 lstat 闭合校验，
   *   基于权威元数据用 compareSemver 取最高版本（同版本优先内置）即时原子切指针；
   *   无任何合格候选则严禁沿用未验证槽位并进入 DEGRADED_BASELINE 明确缺陷降级态。
   * - 复检成功发布 activeSlot 后，若当前运行态 runningExe !== activeSlot.exe，经内部 hotSwapEngineInternal 对齐（无自环死锁）。
   */
  public async reconcileActiveSlotsOnStartup(opts?: { timeoutPerSlotMs?: number }): Promise<void> {
    if (this.startupReconcilePromise) return this.startupReconcilePromise
    const timeoutPerSlotMs = opts?.timeoutPerSlotMs ?? 15_000

    this.startupReconcilePromise = (async () => {
      try {
        if (this.serviceDisabled) {
          this.reconcileReady = true
          return
        }
        await this.ensureStateLoaded()
        await this.cleanupOrphanStagingDirs()

        const slotsToAlign: Array<{ engineId: HotEngineId; slot: SlotRecord }> = []
        let stateMutated = false

        for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
          const st = this.state.engines[engineId]
          const active = st.activeSlot
          if (!active) continue

          // 若桌面安装包内置引擎版本已不低于历史热更槽位（例如桌面刚从 4.2 升到 4.3），
          // 在首启拉起引擎前即刻切回内置引擎，避免在 autoUpdateService 升版对账前误拉旧槽位。
          const bundledVersion = await this.resolveBundledEngineVersion(engineId)
          const activeVersion = normalizeEngineVersion(active.version)
          if (
            bundledVersion &&
            activeVersion &&
            compareSemver(bundledVersion, activeVersion) >= 0
          ) {
            logger.info(
              LogCategory.SYSTEM,
              `[EngineHotUpdate] 启动对账发现内置引擎 (${engineId}@${bundledVersion}) 已不低于历史热更槽位 (${active.version})，切回内置引擎`
            )
            reconcileOnDesktopUpgrade({
              engineState: st,
              newBundledVersion: bundledVersion,
              isActiveContractCompatible: true
            })
            this.negativeCache.delete(engineId)
            this.activeExecutableOverrides.delete(engineId)
            stateMutated = true
            continue
          }

          try {
            const runOne = async (): Promise<boolean> => {
              if (await this.verifySlotClosureSafe(engineId, active.slotDir)) {
                return true
              }

              // 仅在非运行态（或当前未运行该槽位）允许执行历史旧槽原子修复
              const exePath = await resolveExecutableInsideSlot(
                engineId,
                active.slotDir,
                this.platformOverride
              )
              const adapter = this.adapters.get(engineId)
              const runningExe = adapter?.getRunningExecutablePath?.() ?? null
              const isSlotRunning =
                Boolean(adapter?.isRunning?.()) &&
                Boolean(runningExe) &&
                path.resolve(runningExe!).toLowerCase() === path.resolve(exePath).toLowerCase()
              if (isSlotRunning) return false

              const heal = await this.ensureSlotCompanionsReady(engineId, active.slotDir)
              return heal.ok
            }

            let verified = false
            try {
              verified = await Promise.race([
                runOne(),
                new Promise<boolean>(resolve => setTimeout(() => resolve(false), timeoutPerSlotMs))
              ])
            } catch {
              verified = false
            }

            if (!verified) {
              const fallback = await this.selectBestFallbackCandidate(engineId, active.slotDir)
              if (fallback.kind === 'slot') {
                logger.warn(
                  LogCategory.SYSTEM,
                  `[EngineHotUpdate] 历史激活槽位复检失败 (${engineId}@${active.version})，按 semver 原子切换至最高合格历史槽 ${fallback.version}（不删原目录）`
                )
                st.activeSlot = fallback.slot
                st.terminalState = 'idle'
                slotsToAlign.push({ engineId, slot: fallback.slot })
              } else if (fallback.kind === 'bundled') {
                logger.warn(
                  LogCategory.SYSTEM,
                  `[EngineHotUpdate] 历史激活槽位复检失败 (${engineId}@${active.version})，原子回落至已验证内置引擎${fallback.version ? `@${fallback.version}` : ''}（不删槽位目录）`
                )
                st.activeSlot = null
                st.terminalState = 'USING_BUNDLED'
                this.activeExecutableOverrides.delete(engineId)
              } else {
                logger.error(
                  LogCategory.SYSTEM,
                  `[EngineHotUpdate] 历史激活槽位复检失败且无任何合格历史槽或内置引擎候选，进入 DEGRADED_BASELINE 明确缺陷降级态（绝不沿用未验证槽位）: ${engineId}@${active.version}`
                )
                st.activeSlot = null
                st.terminalState = 'DEGRADED_BASELINE'
                this.activeExecutableOverrides.delete(engineId)
              }
              stateMutated = true
            } else {
              slotsToAlign.push({ engineId, slot: active })
            }
          } catch (engineErr) {
            logger.error(
              LogCategory.SYSTEM,
              `[EngineHotUpdate] ${engineId} 启动对账发生未预期异常，Fail-Closed 摘除未验证槽位进入 DEGRADED_BASELINE:`,
              engineErr
            )
            st.activeSlot = null
            st.terminalState = 'DEGRADED_BASELINE'
            this.activeExecutableOverrides.delete(engineId)
            stateMutated = true
          }
        }

        this.reconcileReady = true
        await this.syncOverridesFromState()
        if (stateMutated) {
          await this.persistState()
        }

        // 复检成功后运行态对齐不变量：若引擎已按基线 spawn，经内部 hotSwapEngineInternal 对齐（避免自环 await）
        for (const { engineId, slot } of slotsToAlign) {
          const adapter = this.adapters.get(engineId)
          if (!adapter || !adapter.isRunning?.()) continue
          const expectedExe = await resolveExecutableInsideSlot(
            engineId,
            slot.slotDir,
            this.platformOverride
          )
          const runningExe = adapter.getRunningExecutablePath?.() ?? null
          if (
            runningExe &&
            path.resolve(runningExe).toLowerCase() !== path.resolve(expectedExe).toLowerCase()
          ) {
            logger.info(
              LogCategory.SYSTEM,
              `[EngineHotUpdate] 复检完成检测到运行态 (${runningExe}) 与已验证槽位 (${expectedExe}) 不一致，触发运行态对齐`
            )
            try {
              await this.hotSwapEngineInternal(engineId, slot)
            } catch (err) {
              logger.warn(
                LogCategory.SYSTEM,
                `[EngineHotUpdate] ${engineId} 复检后运行态对齐失败:`,
                err
              )
            }
          }
        }
      } catch (err) {
        logger.error(
          LogCategory.SYSTEM,
          '[EngineHotUpdate] reconcileActiveSlotsOnStartup 捕获未预期异常，保持进程可启动:',
          err
        )
        this.reconcileReady = true
        await this.syncOverridesFromState().catch(() => {})
      }
    })()

    return this.startupReconcilePromise
  }

  public async reconcileAfterDesktopUpgrade(params: {
    newDesktopVersion: string
    bundledVersions: Partial<Record<HotEngineId, string | null>>
    isContractCompatible?: Partial<Record<HotEngineId, boolean>>
  }): Promise<void> {
    if (this.serviceDisabled) return
    await this.ensureStateLoaded()
    if (this.state.desktopAppVersion === params.newDesktopVersion) return
    let anyReconciled = false
    for (const engineId of ['firefly-omni', 'firefly-ai-engine'] as HotEngineId[]) {
      const normalized = normalizeEngineVersion(params.bundledVersions[engineId] ?? null)
      if (!normalized) {
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineHotUpdate] 桌面升版对账跳过 ${engineId}：bundledVersion 缺失或非法（严禁回退 '0.0.0'）`
        )
        continue
      }
      reconcileOnDesktopUpgrade({
        engineState: this.state.engines[engineId],
        newBundledVersion: normalized,
        isActiveContractCompatible: params.isContractCompatible?.[engineId] ?? true
      })
      this.negativeCache.delete(engineId)
      anyReconciled = true
    }
    if (anyReconciled) {
      this.state.desktopAppVersion = params.newDesktopVersion
      if (this.reconcileReady) {
        await this.syncOverridesFromState()
      }
      await this.persistState()
    }
  }
}
