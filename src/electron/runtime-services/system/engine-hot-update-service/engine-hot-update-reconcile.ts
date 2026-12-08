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
  normalizeEngineVersion,
  OMNI_NATIVE_RUNTIME_QUARTET,
  PE_MACHINE_AMD64,
  type PeFileInfo,
  type HotEngineId,
  type HotSwapResult,
  type SlotRecord
} from '@firefly/shared'
import type { CompanionHydrationResult } from './types'
import {
  atomicCopyFileVerified,
  collectRelativeFilesInDir,
  ensureAppLocalVcrt,
  findEngineDownloaderDirsInSlot,
  hasValidCoreVcrtInDir,
  isValidJsonFile,
  pathExists,
  readPeFileInfoSafe,
  readVcrtVersionsInDir,
  resolveExecutableInsideSlot,
  verifyEngineDownloaderVcrtInSlot
} from './vcrt-and-companions'
import { EngineHotUpdateBase } from './engine-hot-update-base'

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
        const info = await readPeFileInfoSafe(dllPath)
        if (!info || info.machine !== PE_MACHINE_AMD64) {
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
            async tmpPath => {
              const info = await readPeFileInfoSafe(tmpPath)
              return info !== null && info.machine === PE_MACHINE_AMD64
            },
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

      // Windows 侧对热更槽位内的 llama-model-download* 显式执行 ensureAppLocalVcrt（单调升级 + 全集 CRT 校验），
      // 防止远端热更包自带旧版 <14.40 CRT 或截断 DLL 时穿透至 System32 触发 0xC0000005。
      if (platform === 'win32') {
        const downloaderDirs = await findEngineDownloaderDirsInSlot(slotDir, exeDir)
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
      const closure = verifyCompanionClosure({ engineId, platform, filesInSlot })
      const allErrors = closure.errors.concat(errors)
      return {
        ok: closure.ok && errors.length === 0,
        errors: allErrors,
        repairedFiles,
        ...(closure.ok && errors.length === 0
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
   * 异步旧槽复检与运行态对齐闭环（启动期单实例锁 + 双 Adapter 注册之后调用）：
   * - 复检期间 getActiveExecutableOverride() 恒返 null，杜绝坏槽抢跑
   * - 历史 activeSlot 不合格时仅在非运行态尝试自愈；仍失败则摘除 activeSlot（不删目录）
   * - 复检成功发布 activeSlot 后，若当前运行态 runningExe !== activeSlot.exe，经 hotSwapEngine 对齐
   */
  public async reconcileActiveSlotsOnStartup(opts?: { timeoutPerSlotMs?: number }): Promise<void> {
    if (this.startupReconcilePromise) return this.startupReconcilePromise
    const timeoutPerSlotMs = opts?.timeoutPerSlotMs ?? 15_000

    this.startupReconcilePromise = (async () => {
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

        const runOne = async (): Promise<boolean> => {
          if (!(await pathExists(active.slotDir))) return false
          const exePath = await resolveExecutableInsideSlot(
            engineId,
            active.slotDir,
            this.platformOverride
          )
          const filesInSlot = await collectRelativeFilesInDir(active.slotDir)
          const vcrtVersions =
            engineId === 'firefly-omni' && this.platformOverride === 'win32'
              ? await readVcrtVersionsInDir(path.dirname(exePath))
              : undefined
          const preCheck = verifyCompanionClosure({
            engineId,
            platform: this.platformOverride,
            filesInSlot,
            vcrtVersions
          })
          const dlVcrtCheck =
            engineId === 'firefly-ai-engine'
              ? await verifyEngineDownloaderVcrtInSlot(active.slotDir, this.platformOverride)
              : { ok: true, errors: [] }
          if (preCheck.ok && dlVcrtCheck.ok) return true

          // 仅在非运行态（或当前未运行该槽位）允许执行历史旧槽原子修复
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
          logger.warn(
            LogCategory.SYSTEM,
            `[EngineHotUpdate] 历史激活槽位复检失败，摘除 activeSlot 并回落基线（不删槽位目录）: ${engineId}@${active.version}`
          )
          st.activeSlot = null
          this.activeExecutableOverrides.delete(engineId)
          stateMutated = true
        } else {
          slotsToAlign.push({ engineId, slot: active })
        }
      }

      this.reconcileReady = true
      await this.syncOverridesFromState()
      if (stateMutated) {
        await this.persistState()
      }

      // 复检成功后运行态对齐不变量：若引擎已按基线 spawn，经 hotSwapEngine 对齐至已验证 activeSlot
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
            await this.hotSwapEngine(engineId, slot)
          } catch (err) {
            logger.warn(
              LogCategory.SYSTEM,
              `[EngineHotUpdate] ${engineId} 复检后运行态对齐失败:`,
              err
            )
          }
        }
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
