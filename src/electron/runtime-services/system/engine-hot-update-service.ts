/**
 * 双引擎独立热更新主进程协调服务 (engine-hot-update-service.ts)
 *
 * 规范依据：docs/specs/engine-hot-update-slot-hydration-and-omni-runtime-hardening-spec.md (v1.4 Frozen)
 * - 持久化 <userData>/hot-engines/state.json（原子写 .fftmp-* + rename，禁落 cwd/tmp，损坏降级）
 * - 抽离通用 ensureAppLocalVcrt 原语与分级伴生自愈 ensureSlotCompanionsReady（CPU ORT major.minor 配对 + DML/DirectML 不可拆）
 * - 同卷短名 .s-* Staging 原子提交（收养复用 / .trash-* / Windows AV 重试 / 启动期 30m 孤儿清扫）
 * - 只读基线自检 verifyBaselineCompanions（活动槽与基线双坏时置 DEGRADED_BASELINE 终态、禁看门狗振荡）
 * - 异步旧槽复检（完成前 override=null；失败摘除 activeSlot 不删目录；成功慢于基线 spawn 时自动 hotSwap 对齐运行态）
 * - 权威 build-identity.json 版本读取（废除 '0.0.0' 回退）、per-engine 单飞去重与 contractFailure/transientFailure 分级负缓存
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { app } from 'electron'

const execFileAsync = promisify(execFile)

async function pathExists(filePath: string): Promise<boolean> {
  if (!filePath) return false
  try {
    await fs.promises.access(filePath)
    return true
  } catch {
    return false
  }
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}
import {
  logger,
  LogCategory,
  isTestEnvironment,
  ResourceLocator,
  HotSwapWatchdogController,
  MIN_HEALTHY_SURVIVAL_MS,
  checkDiskSpace,
  createDefaultEngineState,
  evaluateHotEngineEnvelope,
  reconcileOnDesktopUpgrade,
  verifyCompanionClosure,
  readPeFileVersionFromBuffer,
  isVcRuntimeVersionSupported,
  normalizeEngineVersion,
  OMNI_VCRT_CORE_DLLS,
  OMNI_VCRT_OPTIONAL_DLLS,
  OMNI_NATIVE_RUNTIME_QUARTET,
  MIN_VCRT_VERSION,
  PE_MACHINE_AMD64,
  type PeFileInfo,
  type EngineHotState,
  type HotEngineEnvelope,
  type HotEngineId,
  type HotEnginePlatformKey,
  DESKTOP_ENGINE_CONTRACT_RANGE,
  evaluateEngineCompatibility,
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
const ORPHAN_STAGING_TTL_MS = 30 * 60 * 1000
const CONTRACT_FAILURE_BASE_BACKOFF_MS = 6 * 60 * 60 * 1000
const CONTRACT_FAILURE_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000
const TRANSIENT_FAILURE_BASE_BACKOFF_MS = 5 * 60 * 1000
const TRANSIENT_FAILURE_MAX_BACKOFF_MS = 15 * 60 * 1000
const AV_RENAME_BACKOFF_MS = [50, 150, 400, 1000] as const
const AV_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

export type FailureKind = 'contractFailure' | 'transientFailure'

export interface NegativeCacheEntry {
  version: string
  archiveSha256: string
  kind: FailureKind
  failures: number
  nextRetryAt: number
  reason: string
}

export interface EngineRuntimeAdapter {
  stop: () => Promise<void>
  start: () => Promise<boolean>
  probe: () => Promise<boolean>
  isRunning?: () => boolean
  getRunningExecutablePath?: () => string | null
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

export interface CompanionHydrationResult {
  ok: boolean
  errors: string[]
  repairedFiles: string[]
  errorCode?: 'ERR_COMPANION_ABI_MISMATCH' | 'ERR_COMPANION_CLOSURE_FAILED'
}

export interface BaselineVerifyResult {
  ok: boolean
  errors: string[]
  baselineExePath: string
}

function getCurrentPlatformKey(
  platformOverride?: 'win32' | 'darwin' | 'linux'
): HotEnginePlatformKey {
  const plat = platformOverride ?? process.platform
  const key = `${plat}-${process.arch}`
  switch (key) {
    case 'win32-x64':
    case 'darwin-arm64':
    case 'darwin-x64':
    case 'linux-x64':
    case 'linux-arm64':
      return key
    default:
      if (plat === 'win32') return 'win32-x64'
      if (plat === 'darwin') return 'darwin-arm64'
      return 'linux-x64'
  }
}

function getPlatformName(): 'win32' | 'darwin' | 'linux' {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

async function resolveExecutableInsideSlot(
  engineId: HotEngineId,
  slotDir: string,
  platform: 'win32' | 'darwin' | 'linux' = getPlatformName()
): Promise<string> {
  const isWin = platform === 'win32'
  const exeName =
    engineId === 'firefly-omni'
      ? isWin
        ? 'firefly-omni.exe'
        : 'firefly-omni'
      : isWin
        ? 'firefly-ai-engine.exe'
        : 'firefly-ai-engine'
  const direct = path.join(slotDir, exeName)
  if (await pathExists(direct)) return direct
  return path.join(slotDir, 'bin', exeName)
}

export async function renameWithAvRetry(
  src: string,
  dst: string,
  renameFn: (a: string, b: string) => void | Promise<void> = (a, b) => fs.promises.rename(a, b),
  backoffMs: readonly number[] = AV_RENAME_BACKOFF_MS
): Promise<void> {
  let lastErr: any = null
  for (let i = 0; i <= backoffMs.length; i++) {
    try {
      await renameFn(src, dst)
      return
    } catch (err: any) {
      lastErr = err
      const code = String(err?.code || '')
      if (!AV_TRANSIENT_CODES.has(code) || i === backoffMs.length) {
        throw err
      }
      await sleepMs(backoffMs[i])
    }
  }
  throw lastErr
}

async function readPeFileInfoSafe(filePath: string): Promise<PeFileInfo | null> {
  try {
    const buf = await fs.promises.readFile(filePath)
    return readPeFileVersionFromBuffer(buf)
  } catch {
    return null
  }
}

async function readVcrtVersionsInDir(dir: string): Promise<Record<string, PeFileInfo | null>> {
  const out: Record<string, PeFileInfo | null> = {}
  for (const dll of OMNI_VCRT_CORE_DLLS) {
    const p = path.join(dir, dll)
    if (await pathExists(p)) {
      out[dll] = await readPeFileInfoSafe(p)
    }
  }
  return out
}

async function collectRelativeFilesInDir(
  rootDir: string,
  currentDir: string = rootDir
): Promise<string[]> {
  const out: string[] = []
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(currentDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    if (
      ent.name.startsWith('.s-') ||
      ent.name.startsWith('.trash-') ||
      ent.name.startsWith('.staging-') ||
      ent.name.includes('.fftmp-')
    ) {
      continue
    }
    const full = path.join(currentDir, ent.name)
    if (ent.isDirectory()) {
      out.push(...(await collectRelativeFilesInDir(rootDir, full)))
    } else {
      out.push(path.relative(rootDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

async function atomicCopyFileVerified(
  srcPath: string,
  dstPath: string,
  verifyFn: (tmpPath: string) => boolean | Promise<boolean>,
  renameFn: (a: string, b: string) => void | Promise<void> = (a, b) => fs.promises.rename(a, b),
  backoffMs: readonly number[] = AV_RENAME_BACKOFF_MS
): Promise<void> {
  await fs.promises.mkdir(path.dirname(dstPath), { recursive: true })
  const rand = crypto.randomBytes(4).toString('hex')
  const tmpPath = `${dstPath}.fftmp-${process.pid}-${rand}`
  try {
    await fs.promises.copyFile(srcPath, tmpPath)
    const srcStat = await fs.promises.stat(srcPath)
    const tmpStat = await fs.promises.stat(tmpPath)
    if (srcStat.size !== tmpStat.size || tmpStat.size === 0 || !(await verifyFn(tmpPath))) {
      throw new Error(`ERR_ATOMIC_COPY_VERIFY_FAILED: ${path.basename(dstPath)}`)
    }
    await renameWithAvRetry(tmpPath, dstPath, renameFn, backoffMs)
  } catch (err) {
    try {
      await fs.promises.unlink(tmpPath)
    } catch {}
    throw err
  }
}

async function isValidJsonFile(filePath: string): Promise<boolean> {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object'
  } catch {
    return false
  }
}

/**
 * 收集 firefly-ai-engine 槽位内所有包含 llama-model-download.exe 的目录（去重）。
 * 兼容单层布局（slotDir/firefly-ai-engine.exe + slotDir/bin/llama-model-download）
 * 与二级目录布局（slotDir/bin/firefly-ai-engine.exe + slotDir/bin/llama-model-download）。
 */
export async function findEngineDownloaderDirsInSlot(
  slotDir: string,
  exeDir: string
): Promise<string[]> {
  const rawRoots = [
    exeDir,
    path.join(slotDir, 'bin'),
    path.join(slotDir, 'build', 'extraResources', 'bin'),
    path.join(slotDir, 'extraResources', 'bin'),
    path.join(exeDir, 'bin'),
    path.join(exeDir, 'build', 'extraResources', 'bin'),
    path.join(exeDir, 'extraResources', 'bin')
  ]
  const seenRoots = new Set<string>()
  const seenDirs = new Set<string>()
  const result: string[] = []

  for (const root of rawRoots) {
    const key = path.resolve(root).toLowerCase()
    if (seenRoots.has(key) || !(await pathExists(root))) continue
    seenRoots.add(key)
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      if (ent.name === 'llama-model-download' || ent.name.startsWith('llama-model-download-')) {
        const dir = path.join(root, ent.name)
        const dirKey = path.resolve(dir).toLowerCase()
        if (seenDirs.has(dirKey)) continue
        if (await pathExists(path.join(dir, 'llama-model-download.exe'))) {
          seenDirs.add(dirKey)
          result.push(dir)
        }
      }
    }
  }
  return result
}

/**
 * 只读校验 firefly-ai-engine 槽位内 llama-model-download* 的 App-Local VC++ 14.40+ 全集 CRT 门禁。
 * 供 reconcileActiveSlotsOnStartup、hotSwapEngine、self-contained 与 existingCheck 四条只读路径复用。
 */
export async function verifyEngineDownloaderVcrtInSlot(
  slotDir: string,
  platform: NodeJS.Platform
): Promise<{ ok: boolean; errors: string[] }> {
  if (platform !== 'win32') return { ok: true, errors: [] }
  const exeDir = path.dirname(
    await resolveExecutableInsideSlot('firefly-ai-engine', slotDir, platform)
  )
  const downloaderDirs = await findEngineDownloaderDirsInSlot(slotDir, exeDir)
  if (downloaderDirs.length === 0) return { ok: true, errors: [] }

  const errors: string[] = []
  for (const dlDir of downloaderDirs) {
    const versions = await readVcrtVersionsInDir(dlDir)
    for (const dll of OMNI_VCRT_CORE_DLLS) {
      const info = versions[dll]
      if (!isVcRuntimeVersionSupported(info)) {
        errors.push(
          `[llama-model-download] 缺少或版本不合规的 App-Local VC++ CRT: ${dll} (${info ? `${info.text}, machine=0x${info.machine.toString(16)}` : '缺失/不可读'})`
        )
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 校验目录是否包含全套 4 件 AMD64 且版本 >= 14.40 的合法 VC++ CRT
 */
async function hasValidCoreVcrtInDir(dir: string): Promise<boolean> {
  if (!dir || !(await pathExists(dir))) return false
  const versions = await readVcrtVersionsInDir(dir)
  return OMNI_VCRT_CORE_DLLS.every(dll => isVcRuntimeVersionSupported(versions[dll]))
}

/**
 * 通用无引擎耦合原语：将随包基线 VC++ 14.40+ AMD64 运行库原子落位至目标 exe 同级目录。
 * 严格限定来源为 bundledVcrtSourceDir（禁从 System32 / PATH / 其他槽位借用）。
 * 若目标存在 < 14.40 旧 CRT 或混装，执行整套原子单调升级替换并重跑整套集合门禁。
 */
export async function ensureAppLocalVcrt(
  targetExeDir: string,
  bundledVcrtSourceDir: string,
  opts?: {
    renameFn?: (a: string, b: string) => void | Promise<void>
    backoffMs?: readonly number[]
  }
): Promise<CompanionHydrationResult> {
  const errors: string[] = []
  const repairedFiles: string[] = []
  const renameFn = opts?.renameFn ?? ((a, b) => fs.promises.rename(a, b))
  const backoffMs = opts?.backoffMs ?? AV_RENAME_BACKOFF_MS

  if (!bundledVcrtSourceDir || !(await pathExists(bundledVcrtSourceDir))) {
    return {
      ok: false,
      errors: [`随包 VC++ 运行库基线目录不存在: ${bundledVcrtSourceDir}`],
      repairedFiles
    }
  }

  // 1. 先校验基线 4 件核心 CRT 全集满足 AMD64 >= 14.40
  for (const dll of OMNI_VCRT_CORE_DLLS) {
    const srcPath = path.join(bundledVcrtSourceDir, dll)
    const ver = await readPeFileInfoSafe(srcPath)
    if (!isVcRuntimeVersionSupported(ver, MIN_VCRT_VERSION)) {
      errors.push(
        `随包基线 ${dll} 不满足 AMD64 >= ${MIN_VCRT_VERSION.major}.${MIN_VCRT_VERSION.minor}（实得 ${ver ? `${ver.text} machine=0x${ver.machine.toString(16)}` : 'null'}）`
      )
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, repairedFiles, errorCode: 'ERR_COMPANION_CLOSURE_FAILED' }
  }

  // 2. 判定目标目录 4 件核心 CRT 是否全部达标；只要任一件缺失或 < 14.40，整套原子单调升级替换
  let needsFullSetReplace = false
  let upgradingOldCrt = false
  for (const dll of OMNI_VCRT_CORE_DLLS) {
    const dstPath = path.join(targetExeDir, dll)
    if (!(await pathExists(dstPath))) {
      needsFullSetReplace = true
    } else {
      const ver = await readPeFileInfoSafe(dstPath)
      if (!isVcRuntimeVersionSupported(ver, MIN_VCRT_VERSION)) {
        needsFullSetReplace = true
        upgradingOldCrt = true
      }
    }
  }

  if (needsFullSetReplace) {
    if (upgradingOldCrt) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineHotUpdate] 检测到目标目录存在低于 ${MIN_VCRT_VERSION.major}.${MIN_VCRT_VERSION.minor} 或截断的 VC++ CRT，执行整套原子单调升级替换: ${targetExeDir}`
      )
    }
    const allDlls: string[] = [...OMNI_VCRT_CORE_DLLS]
    for (const optDll of OMNI_VCRT_OPTIONAL_DLLS) {
      if (await pathExists(path.join(bundledVcrtSourceDir, optDll))) {
        allDlls.push(optDll)
      }
    }
    for (const dll of allDlls) {
      const srcPath = path.join(bundledVcrtSourceDir, dll)
      const dstPath = path.join(targetExeDir, dll)
      await atomicCopyFileVerified(
        srcPath,
        dstPath,
        async tmpPath => {
          const info = await readPeFileInfoSafe(tmpPath)
          if (OMNI_VCRT_CORE_DLLS.includes(dll as any)) {
            return isVcRuntimeVersionSupported(info, MIN_VCRT_VERSION)
          }
          return info !== null && info.machine === PE_MACHINE_AMD64
        },
        renameFn,
        backoffMs
      )
      repairedFiles.push(dll)
    }
  }

  // 3. 落位后重跑整套 4 件核心 CRT 集合门禁
  for (const dll of OMNI_VCRT_CORE_DLLS) {
    const ver = await readPeFileInfoSafe(path.join(targetExeDir, dll))
    if (!isVcRuntimeVersionSupported(ver, MIN_VCRT_VERSION)) {
      errors.push(
        `落位后复检失败: ${dll} 不满足 AMD64 >= ${MIN_VCRT_VERSION.major}.${MIN_VCRT_VERSION.minor}`
      )
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    repairedFiles,
    ...(errors.length > 0 ? { errorCode: 'ERR_COMPANION_CLOSURE_FAILED' as const } : {})
  }
}

/**
 * 随包基线只读自检（<10ms，绝不写入安装目录）
 */
export async function verifyBaselineCompanions(
  engineId: HotEngineId,
  baselineExePath: string,
  platform: 'win32' | 'darwin' | 'linux' = getPlatformName()
): Promise<BaselineVerifyResult> {
  if (!baselineExePath || !(await pathExists(baselineExePath))) {
    return {
      ok: false,
      errors: [`随包基线可执行文件不存在: ${baselineExePath}`],
      baselineExePath
    }
  }

  const exeDir = path.dirname(baselineExePath)
  if (engineId === 'firefly-omni') {
    const filesInSlot = await collectRelativeFilesInDir(exeDir)
    const vcrtVersions = platform === 'win32' ? await readVcrtVersionsInDir(exeDir) : undefined
    const res = verifyCompanionClosure({
      engineId,
      platform,
      filesInSlot,
      vcrtVersions
    })
    return { ok: res.ok, errors: res.errors, baselineExePath }
  }

  const fileSet = new Set<string>(await collectRelativeFilesInDir(exeDir))
  const exeBase = path.basename(exeDir).toLowerCase()
  const parentBase = path.basename(path.dirname(exeDir)).toLowerCase()
  const hostRoot =
    exeBase === 'firefly-ai-engine' && parentBase === 'bin'
      ? path.resolve(exeDir, '..', '..')
      : exeBase === 'bin'
        ? path.resolve(exeDir, '..')
        : null
  if (hostRoot) {
    for (const sub of ['bin', 'model']) {
      const subDir = path.join(hostRoot, sub)
      if (await pathExists(subDir)) {
        for (const rel of await collectRelativeFilesInDir(subDir)) {
          fileSet.add(`${sub}/${rel}`)
        }
      }
    }
  }
  const filesInSlot = Array.from(fileSet)
  const res = verifyCompanionClosure({
    engineId,
    platform,
    filesInSlot
  })
  return { ok: res.ok, errors: res.errors, baselineExePath }
}

function isTransientIoError(err: any): boolean {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    AV_TRANSIENT_CODES.has(code) ||
    /\b(EPERM|EACCES|EBUSY|ETIMEDOUT|ECONNRESET|ENOTFOUND)\b/i.test(msg)
  )
}

function isContractFailureError(err: any): boolean {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'ERR_COMPANION_ABI_MISMATCH' ||
    code === 'ERR_COMPANION_CLOSURE_FAILED' ||
    /ERR_COMPANION_ABI_MISMATCH|ERR_COMPANION_CLOSURE_FAILED|ERR_HOT_ARCHIVE_SHA256_MISMATCH|invalid_signature/i.test(
      msg
    )
  )
}

export class EngineHotUpdateService {
  private static instance: EngineHotUpdateService | null = null

  private watchdog: HotSwapWatchdogController | null = null
  private state: HotUpdateRootState
  private readonly stateFilePath: string | null
  private readonly slotsRootDir: string
  private readonly bundledResourcesDir: string | null
  private readonly buildIdentityPath: string | null
  private readonly serviceDisabled: boolean
  private readonly adapters = new Map<HotEngineId, EngineRuntimeAdapter>()
  private readonly activeExecutableOverrides = new Map<HotEngineId, string>()
  private readonly inFlightChecks = new Map<HotEngineId, Promise<HotUpdateCheckOutcome>>()
  private readonly negativeCache = new Map<HotEngineId, NegativeCacheEntry>()
  private readonly fetchEnvelopeFn: (engineId: HotEngineId) => Promise<HotEngineEnvelope>
  private readonly downloadArchiveFn: (assetName: string, destPath: string) => Promise<void>
  private readonly extractArchiveFn: (
    archivePath: string,
    targetDir: string
  ) => void | Promise<void>
  private readonly renameFn: (src: string, dst: string) => void | Promise<void>
  private readonly avBackoffMs: readonly number[]
  private readonly baselineExeResolver: (
    engineId: HotEngineId
  ) => string | null | Promise<string | null>
  private readonly platformOverride: 'win32' | 'darwin' | 'linux'
  private readonly initialDesktopVersion: string
  private readonly skipStartupReconcileGate: boolean
  private stateLoaded = false
  private stateLoadPromise: Promise<void> | null = null
  private persistChain: Promise<void> = Promise.resolve()
  private reconcileReady = false
  private startupReconcilePromise: Promise<void> | null = null
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private periodicTimer: ReturnType<typeof setInterval> | null = null
  private readonly survivalTimers = new Map<HotEngineId, ReturnType<typeof setTimeout>>()

  public constructor(opts?: {
    stateFilePath?: string
    slotsRootDir?: string
    desktopVersion?: string
    bundledResourcesDir?: string
    buildIdentityPath?: string
    platform?: 'win32' | 'darwin' | 'linux'
    fetchEnvelope?: (engineId: HotEngineId) => Promise<HotEngineEnvelope>
    downloadArchive?: (assetName: string, destPath: string) => Promise<void>
    extractArchive?: (archivePath: string, targetDir: string) => void | Promise<void>
    renameFn?: (src: string, dst: string) => void | Promise<void>
    avBackoffMs?: readonly number[]
    resolveBaselineExe?: (engineId: HotEngineId) => string | null | Promise<string | null>
    /** 仅在明确传入 stateFilePath 构造且尚无持久 activeSlot 时自动就绪；有历史 activeSlot 必须经 reconcileActiveSlotsOnStartup 放行 */
    skipStartupReconcileGate?: boolean
  }) {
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

  public static getInstance(): EngineHotUpdateService {
    if (!EngineHotUpdateService.instance) {
      EngineHotUpdateService.instance = new EngineHotUpdateService()
    }
    return EngineHotUpdateService.instance
  }

  public static setInstanceForTesting(instance: EngineHotUpdateService | null): void {
    EngineHotUpdateService.instance = instance
  }

  public isDisabled(): boolean {
    return this.serviceDisabled
  }

  public isReconcileReady(): boolean {
    return this.reconcileReady
  }

  private resolveDesktopVersion(): string {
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

  private async ensureStateLoaded(): Promise<void> {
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

  private persistState(): Promise<void> {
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

  private async syncOverridesFromState(): Promise<void> {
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
        await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
        await fs.promises.writeFile(destPath, buf)
        return
      } catch (err: any) {
        lastErr = err instanceof Error ? err : new Error(String(err))
      }
    }
    throw lastErr || new Error(`ERR_HOT_ARCHIVE_DOWNLOAD_FAILED: ${assetName}`)
  }

  private async extractArchive(archivePath: string, targetDir: string): Promise<void> {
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
