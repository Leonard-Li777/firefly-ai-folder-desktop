/**
 * 双引擎独立热更新 — VC++ CRT、伴生文件校验、AV 重试与 PE 版本探测辅助原语
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import {
  logger,
  LogCategory,
  verifyCompanionClosure,
  detectEngineLayout,
  resolveEngineToolDir,
  readPeMachineFromBuffer,
  readPeFileVersionFromBuffer,
  isVcRuntimeVersionSupported,
  OMNI_VCRT_CORE_DLLS,
  OMNI_VCRT_OPTIONAL_DLLS,
  MIN_VCRT_VERSION,
  PE_MACHINE_AMD64,
  type EngineToolLayout,
  type PeFileInfo,
  type HotEngineId,
  type HotEnginePlatformKey
} from '@firefly/shared'
import {
  AV_RENAME_BACKOFF_MS,
  AV_TRANSIENT_CODES,
  type BaselineVerifyResult,
  type CompanionHydrationResult
} from './types'

export async function pathExists(filePath: string): Promise<boolean> {
  if (!filePath) return false
  try {
    await fs.promises.access(filePath)
    return true
  } catch {
    return false
  }
}

export function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function getCurrentPlatformKey(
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

export function getPlatformName(): 'win32' | 'darwin' | 'linux' {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

export async function resolveExecutableInsideSlot(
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

export async function readPeFileInfoSafe(filePath: string): Promise<PeFileInfo | null> {
  try {
    const buf = await fs.promises.readFile(filePath)
    return readPeFileVersionFromBuffer(buf)
  } catch {
    return null
  }
}

export async function readPeMachineSafe(filePath: string): Promise<number | null> {
  try {
    const buf = await fs.promises.readFile(filePath)
    return readPeMachineFromBuffer(buf)
  } catch {
    return null
  }
}

function isArchiveTopLevelNoiseName(name: string): boolean {
  if (name.startsWith('.')) return true
  const lower = name.toLowerCase()
  return lower === '__macosx' || lower === 'thumbs.db' || lower === 'desktop.ini'
}

/**
 * 若归档解压后将全部内容包裹在单个顶层目录（如 firefly-ai-engine-windows-x64/）中，
 * 且该单顶层目录内存在预期主可执行文件，则原子剥离该单层包装目录至 stagingDir 根部。
 */
export async function unwrapSingleTopLevelDirIfNeeded(
  engineId: HotEngineId,
  stagingDir: string,
  platform: 'win32' | 'darwin' | 'linux' = getPlatformName(),
  opts?: {
    renameFn?: (a: string, b: string) => void | Promise<void>
    backoffMs?: readonly number[]
  }
): Promise<boolean> {
  const directExe = await resolveExecutableInsideSlot(engineId, stagingDir, platform)
  if (await pathExists(directExe)) {
    return false
  }

  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(stagingDir, { withFileTypes: true })
  } catch {
    return false
  }
  const businessEntries = entries.filter(e => !isArchiveTopLevelNoiseName(e.name))
  if (businessEntries.length !== 1) {
    return false
  }

  const singleChildDir = path.join(stagingDir, businessEntries[0].name)
  let childStat: fs.Stats
  try {
    childStat = await fs.promises.lstat(singleChildDir)
  } catch {
    return false
  }
  if (childStat.isSymbolicLink() || !childStat.isDirectory()) {
    return false
  }

  const nestedExe = await resolveExecutableInsideSlot(engineId, singleChildDir, platform)
  let exeStat: fs.Stats
  try {
    exeStat = await fs.promises.lstat(nestedExe)
  } catch {
    return false
  }
  if (exeStat.isSymbolicLink() || !exeStat.isFile() || exeStat.size <= 0) {
    return false
  }

  const renameFn = opts?.renameFn ?? ((a, b) => fs.promises.rename(a, b))
  const backoffMs = opts?.backoffMs ?? AV_RENAME_BACKOFF_MS
  const parentDir = path.dirname(stagingDir)
  const suffix = crypto.randomBytes(3).toString('hex')
  // 使用受 cleanupOrphanStagingDirs / collectRelativeFilesInDir 管控的前缀（.s-* / .trash-*），避免进程崩溃残留孤儿目录
  const tmpUnwrap = path.join(parentDir, `.s-unwrap-${suffix}`)
  const oldStagingTrash = path.join(parentDir, `.trash-unwrap-${suffix}`)
  let movedChildOut = false
  let movedStagingAside = false
  try {
    await renameWithAvRetry(singleChildDir, tmpUnwrap, renameFn, backoffMs)
    movedChildOut = true
    await renameWithAvRetry(stagingDir, oldStagingTrash, renameFn, backoffMs)
    movedStagingAside = true
    await renameWithAvRetry(tmpUnwrap, stagingDir, renameFn, backoffMs)
    await fs.promises.rm(oldStagingTrash, { recursive: true, force: true }).catch(() => {})
    return true
  } catch (err) {
    // 任一步失败优先回滚恢复原 stagingDir 与 singleChildDir，避免丢失已解压内容
    if (movedStagingAside) {
      await renameWithAvRetry(oldStagingTrash, stagingDir, renameFn, backoffMs).catch(() => {})
    }
    if (movedChildOut) {
      await renameWithAvRetry(tmpUnwrap, singleChildDir, renameFn, backoffMs).catch(() => {})
    }
    throw err
  }
}

export async function readVcrtVersionsInDir(
  dir: string
): Promise<Record<string, PeFileInfo | null>> {
  const out: Record<string, PeFileInfo | null> = {}
  for (const dll of OMNI_VCRT_CORE_DLLS) {
    const p = path.join(dir, dll)
    if (await pathExists(p)) {
      out[dll] = await readPeFileInfoSafe(p)
    }
  }
  return out
}

export async function collectRelativeFilesInDir(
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

export async function atomicCopyFileVerified(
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

export async function isValidJsonFile(filePath: string): Promise<boolean> {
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
 * 只读校验 firefly-ai-engine 槽位内 llama-model-download 的 App-Local VC++ 14.40+ 全集 CRT 门禁。
 * 规范依据 §3.4：
 * - 非 Windows 首行短路返回 { ok: true, errors: [] }
 * - Windows 下强制要求传入由 detectEngineLayout(slotDir, platform) 预解析的 layout，
 *   消除与 verifyCompanionClosure 的路径语义漂移；未命中规范布局或缺失下载器目录必返 ok: false。
 */
export async function verifyEngineDownloaderVcrtInSlot(
  slotDir: string,
  platform: NodeJS.Platform,
  layout?: EngineToolLayout | null
): Promise<{ ok: boolean; errors: string[] }> {
  if (platform !== 'win32') return { ok: true, errors: [] }
  if (layout === undefined) {
    throw new Error(
      'ERR_VCRT_LAYOUT_REQUIRED: verifyEngineDownloaderVcrtInSlot 在 win32 下必须传入 detectEngineLayout(slotDir, platform) 结果'
    )
  }
  const missingMsg =
    '[llama-model-download] 槽位内缺失 llama-model-download.exe，无法通过 VC++ CRT 门禁'
  if (layout === null) {
    return { ok: false, errors: [missingMsg] }
  }

  const dlDir = resolveEngineToolDir(slotDir, layout, 'llama-model-download')
  const dlExe = path.join(dlDir, 'llama-model-download.exe')
  try {
    const st = await fs.promises.lstat(dlExe)
    if (!st.isFile() || st.size <= 0) {
      return { ok: false, errors: [missingMsg] }
    }
  } catch {
    return { ok: false, errors: [missingMsg] }
  }

  const errors: string[] = []
  const versions = await readVcrtVersionsInDir(dlDir)
  for (const dll of OMNI_VCRT_CORE_DLLS) {
    const info = versions[dll]
    if (!isVcRuntimeVersionSupported(info)) {
      errors.push(
        `[llama-model-download] 缺少或版本不合规的 App-Local VC++ CRT: ${dll} (${info ? `${info.text}, machine=0x${info.machine.toString(16)}` : '缺失/不可读'})`
      )
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 校验目录是否包含全套 4 件 AMD64 且版本 >= 14.40 的合法 VC++ CRT
 */
export async function hasValidCoreVcrtInDir(dir: string): Promise<boolean> {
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
          if (OMNI_VCRT_CORE_DLLS.includes(dll as any)) {
            const info = await readPeFileInfoSafe(tmpPath)
            return isVcRuntimeVersionSupported(info, MIN_VCRT_VERSION)
          }
          return (await readPeMachineSafe(tmpPath)) === PE_MACHINE_AMD64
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
  const detectedLayout =
    detectEngineLayout(exeDir, platform) ??
    (hostRoot ? detectEngineLayout(hostRoot, platform) : null)
  const res = verifyCompanionClosure({
    engineId,
    platform,
    filesInSlot,
    engineLayout: detectedLayout
  })
  return { ok: res.ok, errors: res.errors, baselineExePath }
}

const FALLBACK_OR_TRANSIENT_CODES = new Set([
  'ARCHIVE_NON_ASCII_PS_FALLBACK',
  'ARCHIVE_PATH_TOO_LONG',
  'ARCHIVE_PS_EXTERNAL_ATTRIBUTES_MISSING',
  'ERR_ARCHIVE_TIMEOUT',
  'ERR_ARCHIVE_DISK_INSUFFICIENT',
  'ERR_ARCHIVE_PROBE_FAILED',
  'ERR_ARCHIVE_ENTRY_COUNT_MISMATCH',
  'ERR_ARCHIVE_TAR_MISSING',
  'ERR_ARCHIVE_UNZIP_MISSING',
  'ERR_POWERSHELL_NOT_FOUND',
  'ENOSPC'
])

export function isTransientIoError(err: any): boolean {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  if (FALLBACK_OR_TRANSIENT_CODES.has(code)) return true
  if (
    /ARCHIVE_NON_ASCII_PS_FALLBACK|ARCHIVE_PATH_TOO_LONG|ARCHIVE_PS_EXTERNAL_ATTRIBUTES_MISSING|ERR_ARCHIVE_TIMEOUT|ERR_ARCHIVE_DISK_INSUFFICIENT|ERR_ARCHIVE_PROBE_FAILED|ERR_ARCHIVE_ENTRY_COUNT_MISMATCH/i.test(
      msg
    )
  ) {
    return true
  }
  return (
    AV_TRANSIENT_CODES.has(code) ||
    /\b(EPERM|EACCES|EBUSY|ENOSPC|ETIMEDOUT|ECONNRESET|ENOTFOUND)\b/i.test(msg)
  )
}

export function isDeterministicPackageDefectError(err: any): boolean {
  if (isTransientIoError(err)) return false
  if (err?.deterministicDefect === true) return true
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'ERR_ARCHIVE_PATH_VIOLATION' ||
    code === 'ERR_COMPANION_ABI_MISMATCH' ||
    code === 'ERR_COMPANION_CLOSURE_FAILED' ||
    code === 'ERR_HOT_ARCHIVE_SHA256_MISMATCH' ||
    /ERR_ARCHIVE_PATH_VIOLATION|ERR_COMPANION_ABI_MISMATCH|ERR_COMPANION_CLOSURE_FAILED|ERR_HOT_ARCHIVE_SHA256_MISMATCH|invalid_signature/i.test(
      msg
    )
  )
}

export function isContractFailureError(err: any): boolean {
  return isDeterministicPackageDefectError(err)
}
