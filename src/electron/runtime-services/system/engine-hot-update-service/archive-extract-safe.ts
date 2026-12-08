// @win-archive-contract: v1
/**
 * 归档安全解压契约实现（Windows 加固 + POSIX 对齐，Electron 主进程全异步）
 *
 * 规范依据：docs/specs/resource-integrity-gating-and-archive-hardening-spec.md §3.1 & §3.4
 * - 严禁使用 spawnSync / execSync；全链路异步 child_process.spawn + 超时进程终止契约
 * - Windows 优先锁定 %SystemRoot%\System32\tar.exe（ia32 优先 Sysnative），严禁回退裸 'tar'
 * - .zip 回退 PowerShell 5.1 时大小写不敏感清理全部 PSModulePath 变体，通过环境变量传参，
 *   同进程内先 OpenRead 最小安全预检并 Dispose 再 ExtractToDirectory
 * - 支持外置 1 字节写探针、BigInt 磁盘空间硬校验、normalizeArchiveEntryPath、isWithinRoot、
 *   installNewDirectory / replaceDirectory（失败回滚保护唯一 oldPath 副本）
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { logger, LogCategory } from '@firefly/shared'
import { AV_RENAME_BACKOFF_MS } from './types'
import { renameWithAvRetry } from './vcrt-and-companions'

/** 全仓统一的临时/旧目录/孤儿/探针 8 位十六进制后缀正则 */
export const WIN_ARCHIVE_TEMP_SUFFIX_RE = /\.(tmp|old|orphan|probe)-[0-9a-f]{8}(\.zip)?$/

/** PowerShell 5.1 260 字符路径安全上限（保留 20 字符余量） */
export const PS_FALLBACK_MAX_PATH_LENGTH = 240

const WINDOWS_RESERVED_DEVICE_RE = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])(\..*)?$/i

const TAR_LIST_LINE_RE = /^([-dlh])[rwxstST-]{9}[@+.]?\s+/

const ZIP_EOCD_SIG = 0x06054b50
const ZIP_CD_SIG = 0x02014b50
const ZIP_ZIP64_LOCATOR_SIG = 0x07064b50
const ZIP_ZIP64_EOCD_SIG = 0x06064b50

export type ArchiveErrorCode =
  | 'ERR_ARCHIVE_PATH_VIOLATION'
  | 'ERR_ARCHIVE_UNSAFE_ENTRY'
  | 'ERR_ARCHIVE_EMPTY_OUTPUT'
  | 'ERR_ARCHIVE_ENTRY_COUNT_MISMATCH'
  | 'ERR_ARCHIVE_TIMEOUT'
  | 'ERR_ARCHIVE_MUTATED'
  | 'ERR_ARCHIVE_PROBE_FAILED'
  | 'ERR_ARCHIVE_DISK_INSUFFICIENT'
  | 'ERR_ARCHIVE_TAR_MISSING'
  | 'ERR_ARCHIVE_UNZIP_MISSING'
  | 'ERR_POWERSHELL_NOT_FOUND'
  | 'ERR_REPLACE_DIR_ROLLBACK_FAILED'
  | 'ARCHIVE_NON_ASCII_PS_FALLBACK'
  | 'ARCHIVE_PATH_TOO_LONG'
  | 'ARCHIVE_PS_EXTERNAL_ATTRIBUTES_MISSING'

export interface ArchiveError extends Error {
  code: ArchiveErrorCode | string
  terminal?: boolean
  deterministicDefect?: boolean
  oldPath?: string
  targetPath?: string
}

export function createArchiveError(
  code: ArchiveErrorCode,
  message: string,
  extra?: {
    terminal?: boolean
    deterministicDefect?: boolean
    oldPath?: string
    targetPath?: string
  }
): ArchiveError {
  const err = new Error(`${code}: ${message}`) as ArchiveError
  err.code = code
  if (extra?.terminal !== undefined) err.terminal = extra.terminal
  if (extra?.deterministicDefect !== undefined) err.deterministicDefect = extra.deterministicDefect
  if (extra?.oldPath !== undefined) err.oldPath = extra.oldPath
  if (extra?.targetPath !== undefined) err.targetPath = extra.targetPath
  return err
}

export interface WinBinaryResolveDeps {
  existsSync?: (p: string) => boolean
  env?: NodeJS.ProcessEnv
  arch?: string
}

export interface SpawnResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  spawnError: NodeJS.ErrnoException | null
  stdout: string
  stderr: string
}

export type SpawnCommandFn = (
  command: string,
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv
    timeoutMs: number
    platform: NodeJS.Platform
    graceMs?: number
    killWaitMs?: number
  }
) => Promise<SpawnResult>

export interface ExtractArchiveSafeOptions {
  platform?: NodeJS.Platform
  timeoutMs?: number
  /** 仅用于单测缩短超时宽限期 */
  graceMs?: number
  killWaitMs?: number
  resolveWinTarExe?: () => string | null
  resolveWinPowerShellExe?: () => string
  renameFn?: (src: string, dst: string) => void | Promise<void>
  avBackoffMs?: readonly number[]
  spawnFn?: SpawnCommandFn
  statfsFn?: (targetPath: string) => Promise<{ bavail: bigint | number; bsize: bigint | number }>
  /** 强制测试写探针或校验失败钩子 */
  onAfterExtractBeforeVerify?: (tempDir: string) => void | Promise<void>
}

export interface ArchiveEntryInfo {
  rawPath: string
  type: '-' | 'd' | 'l' | 'h' | string
  sizeBytes: bigint
  linkTarget?: string
  externalAttributes?: number
}

export interface NormalizedEntryResult {
  normalized: string
  segments: string[]
  isDir: boolean
}

function randomHex8(): string {
  return crypto.randomBytes(4).toString('hex')
}

function getSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'systemroot' && v && v.trim()) {
      return v.trim()
    }
  }
  return 'C:\\Windows'
}

/**
 * 解析 Windows 系统内置 tar.exe 绝对路径（严禁回退裸 'tar'，永不抛错）
 */
export function resolveWinTarExe(deps?: WinBinaryResolveDeps): string | null {
  const exists = deps?.existsSync ?? fs.existsSync
  const env = deps?.env ?? process.env
  const arch = deps?.arch ?? process.arch
  const sysRoot = getSystemRoot(env)
  const candidates: string[] = []
  if (arch === 'ia32') {
    candidates.push(path.win32.join(sysRoot, 'Sysnative', 'tar.exe'))
  }
  candidates.push(path.win32.join(sysRoot, 'System32', 'tar.exe'))
  for (const c of candidates) {
    try {
      if (exists(c)) return c
    } catch {}
  }
  return null
}

/**
 * 解析 Windows PowerShell 5.1 绝对路径（缺失直接抛错）
 */
export function resolveWinPowerShellExe(deps?: WinBinaryResolveDeps): string {
  const exists = deps?.existsSync ?? fs.existsSync
  const env = deps?.env ?? process.env
  const arch = deps?.arch ?? process.arch
  const sysRoot = getSystemRoot(env)
  const candidates: string[] = []
  if (arch === 'ia32') {
    candidates.push(
      path.win32.join(sysRoot, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    )
  }
  candidates.push(
    path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  )
  for (const c of candidates) {
    try {
      if (exists(c)) return c
    } catch {}
  }
  throw createArchiveError(
    'ERR_POWERSHELL_NOT_FOUND',
    `无法定位 Windows PowerShell 5.1: ${candidates.join(', ')}`,
    { terminal: true }
  )
}

/**
 * 归档条目路径安全归一化与边界校验
 */
export function normalizeArchiveEntryPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): NormalizedEntryResult {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw createArchiveError('ERR_ARCHIVE_PATH_VIOLATION', '归档条目路径为空', {
      terminal: true,
      deterministicDefect: true
    })
  }
  if (/[\x00-\x1f]/.test(rawPath)) {
    throw createArchiveError(
      'ERR_ARCHIVE_PATH_VIOLATION',
      `归档条目包含 NUL 或控制字符: ${JSON.stringify(rawPath)}`,
      { terminal: true, deterministicDefect: true }
    )
  }

  // 拒绝 UNC / 设备命名空间 / 前导斜杠或反斜杠 / 盘符路径
  if (
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    rawPath.startsWith('//') ||
    /^[A-Za-z]:/.test(rawPath)
  ) {
    throw createArchiveError(
      'ERR_ARCHIVE_PATH_VIOLATION',
      `归档条目包含非法绝对路径、盘符或 UNC/设备前缀: ${rawPath}`,
      { terminal: true, deterministicDefect: true }
    )
  }

  let p = rawPath.replace(/\\/g, '/')
  const isDir = p.endsWith('/')

  // 剥离前导 ./
  while (p.startsWith('./')) {
    p = p.slice(2)
  }
  if (p === '.' || p === '') {
    return { normalized: '', segments: [], isDir: true }
  }

  // 剥离目录条目末尾单个 /
  if (isDir && p.endsWith('/')) {
    p = p.slice(0, -1)
  }

  // 剥离后再次检查开头（防 ./../ 或 .//a）
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) {
    throw createArchiveError(
      'ERR_ARCHIVE_PATH_VIOLATION',
      `归档条目归一化后仍为非法绝对/盘符路径: ${rawPath}`,
      { terminal: true, deterministicDefect: true }
    )
  }

  const segments = p.split('/')
  const isWin = platform === 'win32'

  for (const seg of segments) {
    if (seg.length === 0) {
      throw createArchiveError(
        'ERR_ARCHIVE_PATH_VIOLATION',
        `归档条目包含非法空段 (a//b): ${rawPath}`,
        { terminal: true, deterministicDefect: true }
      )
    }
    if (seg === '..' || seg === '.') {
      throw createArchiveError(
        'ERR_ARCHIVE_PATH_VIOLATION',
        `归档条目包含非法相对穿越段 (${seg}): ${rawPath}`,
        { terminal: true, deterministicDefect: true }
      )
    }
    if (isWin) {
      if (seg.includes(':')) {
        throw createArchiveError(
          'ERR_ARCHIVE_PATH_VIOLATION',
          `Windows 归档条目禁止包含 NTFS ADS 冒号: ${rawPath}`,
          { terminal: true, deterministicDefect: true }
        )
      }
      if (/[ .]$/.test(seg)) {
        throw createArchiveError(
          'ERR_ARCHIVE_PATH_VIOLATION',
          `Windows 归档条目禁止尾随空格或点: ${rawPath}`,
          { terminal: true, deterministicDefect: true }
        )
      }
      if (WINDOWS_RESERVED_DEVICE_RE.test(seg)) {
        throw createArchiveError(
          'ERR_ARCHIVE_PATH_VIOLATION',
          `Windows 归档条目禁止保留设备名 (${seg}): ${rawPath}`,
          { terminal: true, deterministicDefect: true }
        )
      }
    }
  }

  return { normalized: segments.join('/'), segments, isDir }
}

function resolveCanonicalPath(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p)
  if (platform === 'win32') {
    // 尝试用 realpathSync.native 展开 8.3 短名与真实大小写（若路径尚不存在则回溯最近存在祖先）
    const tail: string[] = []
    let cur = resolved
    while (true) {
      try {
        const real = fs.realpathSync.native(cur)
        return tail.length > 0 ? path.join(real, ...tail.reverse()) : real
      } catch {
        const parent = path.dirname(cur)
        if (parent === cur) return resolved
        tail.push(path.basename(cur))
        cur = parent
      }
    }
  }
  try {
    return fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

/**
 * 边界感知的根目录包含校验（防 root-evil 前缀绕过、Windows 8.3 短名与盘符根 C:\ 误判）
 */
export function isWithinRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const sep = platform === 'win32' ? '\\' : '/'
  let normRoot = resolveCanonicalPath(root, platform)
  let normCand = resolveCanonicalPath(candidate, platform)

  if (platform === 'win32') {
    normRoot = normRoot.replace(/[\\/]+$/, '').toLowerCase()
    normCand = normCand.replace(/[\\/]+$/, '').toLowerCase()
  } else {
    if (normRoot.length > 1) {
      normRoot = normRoot.replace(/\/+$/, '')
    }
    if (normCand.length > 1) {
      normCand = normCand.replace(/\/+$/, '')
    }
  }

  if (normCand === normRoot) return true
  if (normRoot === '/') return normCand.startsWith('/')
  return normCand.startsWith(normRoot + sep)
}

export function isMetadataArchivePath(normPosix: string): boolean {
  if (!normPosix) return true
  if (normPosix === '__MACOSX' || normPosix.startsWith('__MACOSX/')) return true
  const base = path.posix.basename(normPosix)
  if (base.startsWith('._')) return true
  return false
}

/**
 * 断言全部归档条目满足安全谓词，并返回非目录非元数据条目总数与 BigInt 展开字节数
 */
export function assertSafeArchiveEntries(
  entries: ArchiveEntryInfo[],
  opts: {
    platform: NodeJS.Platform
    isZip: boolean
    isPsFallback?: boolean
  }
): { expectedEntryCount: number; declaredTotalBytes: bigint } {
  const effectivePlatform: NodeJS.Platform = opts.isPsFallback ? 'win32' : opts.platform
  const isWin = effectivePlatform === 'win32'

  const dirPaths = new Set<string>()
  const filePaths = new Set<string>()
  const seenLower = new Map<string, string>()

  let expectedEntryCount = 0
  let declaredTotalBytes = 0n

  for (const entry of entries) {
    const norm = normalizeArchiveEntryPath(entry.rawPath, effectivePlatform)
    if (!norm.normalized) continue

    const isDirEntry = entry.type === 'd' || norm.isDir
    const key = isWin ? norm.normalized.toLowerCase() : norm.normalized

    // 类型门禁：拒绝硬链接 h 与非 -dl 类型
    if (entry.type === 'h') {
      throw createArchiveError(
        'ERR_ARCHIVE_UNSAFE_ENTRY',
        `归档禁止包含硬链接条目: ${entry.rawPath}`,
        { terminal: true, deterministicDefect: true }
      )
    }
    if (entry.type !== '-' && entry.type !== 'd' && entry.type !== 'l') {
      throw createArchiveError(
        'ERR_ARCHIVE_UNSAFE_ENTRY',
        `归档包含非法条目类型 (${entry.type}): ${entry.rawPath}`,
        { terminal: true, deterministicDefect: true }
      )
    }

    // 符号链接门禁：Windows 与所有平台 .zip 全拒；仅 POSIX .tar.gz 放行相对路径版本化动态库软链
    if (entry.type === 'l') {
      if (isWin || opts.isZip) {
        throw createArchiveError(
          'ERR_ARCHIVE_UNSAFE_ENTRY',
          `禁止在 Windows 或 .zip 中包含符号链接: ${entry.rawPath}`,
          { terminal: true, deterministicDefect: true }
        )
      }
      const target = entry.linkTarget || ''
      if (!target || target.startsWith('/') || target.includes('\0')) {
        throw createArchiveError(
          'ERR_ARCHIVE_UNSAFE_ENTRY',
          `POSIX 归档符号链接目标非法: ${entry.rawPath} -> ${target}`,
          { terminal: true, deterministicDefect: true }
        )
      }
      // 校验软链相对解析后不逃逸归档根
      const parentPosix = path.posix.dirname(norm.normalized)
      const joined =
        parentPosix === '.'
          ? path.posix.normalize(target)
          : path.posix.normalize(path.posix.join(parentPosix, target))
      if (joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
        throw createArchiveError(
          'ERR_ARCHIVE_UNSAFE_ENTRY',
          `POSIX 归档符号链接逃逸根目录: ${entry.rawPath} -> ${target}`,
          { terminal: true, deterministicDefect: true }
        )
      }
    }

    // 大小写不敏感碰撞检查（Windows）
    if (isWin) {
      const prev = seenLower.get(key)
      if (prev && prev !== norm.normalized) {
        throw createArchiveError(
          'ERR_ARCHIVE_PATH_VIOLATION',
          `Windows 归档检测到大小写碰撞: ${prev} vs ${norm.normalized}`,
          { terminal: true, deterministicDefect: true }
        )
      }
      seenLower.set(key, norm.normalized)
    }

    // 检查文件/目录前缀冲突
    if (isDirEntry) {
      if (filePaths.has(key)) {
        throw createArchiveError(
          'ERR_ARCHIVE_PATH_VIOLATION',
          `归档存在文件与目录同名冲突: ${norm.normalized}`,
          { terminal: true, deterministicDefect: true }
        )
      }
      dirPaths.add(key)
    } else {
      if (dirPaths.has(key)) {
        throw createArchiveError(
          'ERR_ARCHIVE_PATH_VIOLATION',
          `归档存在目录与文件同名冲突: ${norm.normalized}`,
          { terminal: true, deterministicDefect: true }
        )
      }
      // 检查所有祖先段不能已是普通文件
      for (let i = 1; i < norm.segments.length; i++) {
        const ancestor = norm.segments.slice(0, i).join('/')
        const ancestorKey = isWin ? ancestor.toLowerCase() : ancestor
        if (filePaths.has(ancestorKey)) {
          throw createArchiveError(
            'ERR_ARCHIVE_PATH_VIOLATION',
            `归档存在文件与子路径前缀冲突: ${ancestor} vs ${norm.normalized}`,
            { terminal: true, deterministicDefect: true }
          )
        }
        dirPaths.add(ancestorKey)
      }
      filePaths.add(key)
      if (!isMetadataArchivePath(norm.normalized)) {
        expectedEntryCount++
      }
      if (entry.sizeBytes > 0n) {
        declaredTotalBytes += entry.sizeBytes
      }
    }
  }

  return { expectedEntryCount, declaredTotalBytes }
}

/**
 * 纯 Node 读取 ZIP 中央目录（零外部进程依赖，精确提取条目名、未压缩大小与 ExternalAttributes 软链位）
 */
export async function inspectZipCentralDirectory(archivePath: string): Promise<ArchiveEntryInfo[]> {
  const fh = await fs.promises.open(archivePath, 'r')
  try {
    const stat = await fh.stat()
    const fileSize = stat.size
    if (fileSize < 22) {
      throw createArchiveError('ERR_ARCHIVE_UNSAFE_ENTRY', 'ZIP 文件过小，缺少中央目录结尾记录', {
        terminal: true,
        deterministicDefect: true
      })
    }

    const tailLen = Math.min(fileSize, 65535 + 22)
    const tailBuf = Buffer.alloc(tailLen)
    await fh.read(tailBuf, 0, tailLen, fileSize - tailLen)

    let eocdOffsetInTail = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === ZIP_EOCD_SIG) {
        eocdOffsetInTail = i
        break
      }
    }
    if (eocdOffsetInTail === -1) {
      throw createArchiveError('ERR_ARCHIVE_UNSAFE_ENTRY', 'ZIP 缺少有效 EOCD 签名', {
        terminal: true,
        deterministicDefect: true
      })
    }

    let cdCount = BigInt(tailBuf.readUInt16LE(eocdOffsetInTail + 10))
    let cdSize = BigInt(tailBuf.readUInt32LE(eocdOffsetInTail + 12))
    let cdOffset = BigInt(tailBuf.readUInt32LE(eocdOffsetInTail + 16))

    // 支持 ZIP64
    if (cdCount === 0xffffn || cdSize === 0xffffffffn || cdOffset === 0xffffffffn) {
      const locatorOffset = fileSize - tailLen + eocdOffsetInTail - 20
      if (locatorOffset >= 0) {
        const locBuf = Buffer.alloc(20)
        await fh.read(locBuf, 0, 20, locatorOffset)
        if (locBuf.readUInt32LE(0) === ZIP_ZIP64_LOCATOR_SIG) {
          const z64Offset = Number(locBuf.readBigUInt64LE(8))
          const z64Buf = Buffer.alloc(56)
          await fh.read(z64Buf, 0, 56, z64Offset)
          if (z64Buf.readUInt32LE(0) === ZIP_ZIP64_EOCD_SIG) {
            cdCount = z64Buf.readBigUInt64LE(32)
            cdSize = z64Buf.readBigUInt64LE(40)
            cdOffset = z64Buf.readBigUInt64LE(48)
          }
        }
      }
    }

    if (cdSize === 0n || cdCount === 0n) {
      return []
    }

    const cdBuf = Buffer.alloc(Number(cdSize))
    await fh.read(cdBuf, 0, Number(cdSize), Number(cdOffset))

    const entries: ArchiveEntryInfo[] = []
    let pos = 0
    while (pos + 46 <= cdBuf.length && BigInt(entries.length) < cdCount) {
      if (cdBuf.readUInt32LE(pos) !== ZIP_CD_SIG) {
        throw createArchiveError(
          'ERR_ARCHIVE_UNSAFE_ENTRY',
          `ZIP 中央目录记录签名损坏 (offset=${pos})`,
          { terminal: true, deterministicDefect: true }
        )
      }
      let uncompressedSize = BigInt(cdBuf.readUInt32LE(pos + 24))
      const nameLen = cdBuf.readUInt16LE(pos + 28)
      const extraLen = cdBuf.readUInt16LE(pos + 30)
      const commentLen = cdBuf.readUInt16LE(pos + 32)
      const externalAttrs = cdBuf.readUInt32LE(pos + 38)

      const nameBuf = cdBuf.subarray(pos + 46, pos + 46 + nameLen)
      const rawPath = nameBuf.toString('utf8')

      // ZIP64 扩展字段读取真实未压缩大小
      if (uncompressedSize === 0xffffffffn && extraLen >= 4) {
        let ep = pos + 46 + nameLen
        const extraEnd = ep + extraLen
        while (ep + 4 <= extraEnd) {
          const headerId = cdBuf.readUInt16LE(ep)
          const dataSize = cdBuf.readUInt16LE(ep + 2)
          if (headerId === 0x0001 && ep + 4 + 8 <= extraEnd) {
            uncompressedSize = cdBuf.readBigUInt64LE(ep + 4)
            break
          }
          ep += 4 + dataSize
        }
      }

      const unixMode = (externalAttrs >>> 16) & 0xf000
      const isWinReparsePoint = (externalAttrs & 0x0400) !== 0
      let type: ArchiveEntryInfo['type'] = '-'
      if (unixMode === 0xa000 || isWinReparsePoint) {
        type = 'l'
      } else if (unixMode === 0x4000 || rawPath.endsWith('/') || rawPath.endsWith('\\')) {
        type = 'd'
      }

      entries.push({
        rawPath,
        type,
        sizeBytes: uncompressedSize,
        externalAttributes: externalAttrs
      })

      pos += 46 + nameLen + extraLen + commentLen
    }

    return entries
  } finally {
    await fh.close()
  }
}

/**
 * 解析 tar -tvf 标准输出（固定 LANG=C.UTF-8，跳过空行，不可解析行 Fail-Closed 抛错）
 */
export function parseTarListOutput(stdout: string): ArchiveEntryInfo[] {
  const entries: ArchiveEntryInfo[] = []
  const lines = stdout.split(/\r?\n/)
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue
    const m = TAR_LIST_LINE_RE.exec(rawLine)
    if (!m) {
      throw createArchiveError(
        'ERR_ARCHIVE_UNSAFE_ENTRY',
        `tar -tvf 存在不可解析输出行（Fail-Closed）: ${rawLine}`,
        { terminal: true, deterministicDefect: true }
      )
    }
    const type = m[1]
    // 兼容 GNU tar 与 bsdtar 输出格式：
    // GNU tar: -rw-r--r-- user/group   1234 2026-01-01 00:00 path/to/file
    // bsdtar:  -rw-r--r--  0 user   group  1234 Jan  1 00:00 path/to/file
    const gnuMatch =
      /^([-dlh])[rwxstST-]{9}[@+.]?\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/.exec(
        rawLine
      )
    const bsdMatch =
      /^([-dlh])[rwxstST-]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4})\s+(.+)$/.exec(
        rawLine
      )
    const matched = gnuMatch || bsdMatch
    if (!matched) {
      throw createArchiveError(
        'ERR_ARCHIVE_UNSAFE_ENTRY',
        `tar -tvf 条目列格式无法识别（Fail-Closed）: ${rawLine}`,
        { terminal: true, deterministicDefect: true }
      )
    }
    const sizeBytes = BigInt(matched[2])
    let namePart = matched[3]
    let linkTarget: string | undefined
    if (type === 'l') {
      const arrowIdx = namePart.indexOf(' -> ')
      if (arrowIdx !== -1) {
        linkTarget = namePart.slice(arrowIdx + 4)
        namePart = namePart.slice(0, arrowIdx)
      }
    } else if (type === 'h') {
      const linkIdx = namePart.indexOf(' link to ')
      if (linkIdx !== -1) {
        namePart = namePart.slice(0, linkIdx)
      }
    }
    entries.push({
      rawPath: namePart,
      type,
      sizeBytes,
      linkTarget
    })
  }
  return entries
}

/**
 * 异步子进程执行器（严格遵守超时终止契约：POSIX SIGTERM→3s→SIGKILL→2s；Windows kill()→3s）
 */
export function spawnCommandWithTimeout(
  command: string,
  args: string[],
  opts: {
    env?: NodeJS.ProcessEnv
    timeoutMs: number
    platform: NodeJS.Platform
    graceMs?: number
    killWaitMs?: number
  }
): Promise<SpawnResult> {
  const graceMs = opts.graceMs ?? 3_000
  const killWaitMs = opts.killWaitMs ?? 2_000

  return new Promise<SpawnResult>(resolve => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let spawnError: NodeJS.ErrnoException | null = null
    let child: ChildProcess

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (graceTimer) clearTimeout(graceTimer)
      if (hardTimer) clearTimeout(hardTimer)
      resolve({ exitCode, signal, timedOut, spawnError, stdout, stderr })
    }

    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        env: opts.env
      })
    } catch (err: any) {
      spawnError = err
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError,
        stdout: '',
        stderr: ''
      })
      return
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      stdout += String(chunk)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      stderr += String(chunk)
    })

    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let hardTimer: ReturnType<typeof setTimeout> | null = null

    const timeoutTimer = setTimeout(() => {
      timedOut = true
      if (opts.platform === 'win32') {
        try {
          child.kill()
        } catch {}
        graceTimer = setTimeout(() => {
          finish(null, 'SIGKILL')
        }, graceMs)
      } else {
        try {
          child.kill('SIGTERM')
        } catch {}
        graceTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {}
          hardTimer = setTimeout(() => {
            finish(null, 'SIGKILL')
          }, killWaitMs)
        }, graceMs)
      }
    }, opts.timeoutMs)

    child.once('error', (err: NodeJS.ErrnoException) => {
      spawnError = err
      finish(null, null)
    })

    child.once('close', (code, signal) => {
      finish(code, signal)
    })
  })
}

/**
 * 解除只读权限（目录 0o777 防 POSIX 丢 +x，常规文件 0o666）并带重试递归删除
 */
export async function chmodAndRemoveRecursive(targetPath: string): Promise<void> {
  const walkChmod = async (cur: string): Promise<void> => {
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(cur)
    } catch {
      return
    }
    if (st.isSymbolicLink()) return
    if (st.isDirectory()) {
      try {
        await fs.promises.chmod(cur, 0o777)
      } catch {}
      let children: fs.Dirent[] = []
      try {
        children = await fs.promises.readdir(cur, { withFileTypes: true })
      } catch {
        return
      }
      for (const child of children) {
        await walkChmod(path.join(cur, child.name))
      }
    } else if (st.isFile()) {
      try {
        await fs.promises.chmod(cur, 0o666)
      } catch {}
    }
  }

  await walkChmod(targetPath)
  await fs.promises.rm(targetPath, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200
  })
}

/**
 * 递归统计非空常规业务文件（排除点文件、__MACOSX、Thumbs.db、desktop.ini 与符号链接）
 */
export async function collectBusinessFiles(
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
    if (ent.name.startsWith('.') || ent.name === '__MACOSX') continue
    const lower = ent.name.toLowerCase()
    if (lower === 'thumbs.db' || lower === 'desktop.ini') continue
    const full = path.join(currentDir, ent.name)
    let st: fs.Stats
    try {
      st = await fs.promises.lstat(full)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      out.push(...(await collectBusinessFiles(rootDir, full)))
    } else if (st.isFile() && st.size > 0) {
      out.push(path.relative(rootDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

/**
 * 解压后全量落盘校验：lstat 软链拦截 + 双侧 realpath + isWithinRoot 边界 + 非元数据条目数闭合
 */
export async function verifyExtractedFiles(
  tempDir: string,
  expectedEntryCount: number,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  const isWin = platform === 'win32'
  let actualCount = 0

  const walk = async (curDir: string): Promise<void> => {
    const entries = await fs.promises.readdir(curDir, { withFileTypes: true })
    for (const ent of entries) {
      const full = path.join(curDir, ent.name)
      const relPosix = path.relative(tempDir, full).replace(/\\/g, '/')
      const st = await fs.promises.lstat(full)

      if (st.isSymbolicLink()) {
        if (isWin) {
          throw createArchiveError(
            'ERR_ARCHIVE_UNSAFE_ENTRY',
            `Windows 解压产物禁止包含符号链接/联接点: ${relPosix}`,
            { terminal: true, deterministicDefect: true }
          )
        }
        // POSIX: 目标必须存在、为常规文件且 realpath 落在 tempDir 内
        let realTarget: string
        try {
          realTarget = await fs.promises.realpath(full)
        } catch {
          throw createArchiveError(
            'ERR_ARCHIVE_UNSAFE_ENTRY',
            `POSIX 归档包含悬空或循环符号链接: ${relPosix}`,
            { terminal: true, deterministicDefect: true }
          )
        }
        if (!isWithinRoot(tempDir, realTarget, platform)) {
          throw createArchiveError(
            'ERR_ARCHIVE_PATH_VIOLATION',
            `POSIX 归档符号链接逃逸解压根目录: ${relPosix} -> ${realTarget}`,
            { terminal: true, deterministicDefect: true }
          )
        }
        const targetStat = await fs.promises.stat(realTarget)
        if (!targetStat.isFile()) {
          throw createArchiveError(
            'ERR_ARCHIVE_UNSAFE_ENTRY',
            `POSIX 归档符号链接目标非常规文件: ${relPosix}`,
            { terminal: true, deterministicDefect: true }
          )
        }
        if (!isMetadataArchivePath(relPosix)) {
          actualCount++
        }
        continue
      }

      if (!isWithinRoot(tempDir, full, platform)) {
        throw createArchiveError('ERR_ARCHIVE_PATH_VIOLATION', `解压落盘文件越界: ${relPosix}`, {
          terminal: true,
          deterministicDefect: true
        })
      }

      if (st.isDirectory()) {
        await walk(full)
      } else if (st.isFile()) {
        if (!isMetadataArchivePath(relPosix)) {
          actualCount++
        }
      }
    }
  }

  await walk(tempDir)

  if (actualCount !== expectedEntryCount) {
    throw createArchiveError(
      'ERR_ARCHIVE_ENTRY_COUNT_MISMATCH',
      `解压落盘条目数不闭合: expected=${expectedEntryCount}, actual=${actualCount}`,
      { terminal: false, deterministicDefect: false }
    )
  }
}

/**
 * 新建目录安装（同卷 AV 重试 rename；跨卷 EXDEV 降级 cp 并在失败时清理半成品）
 */
export async function installNewDirectory(
  tempDir: string,
  targetDir: string,
  opts?: {
    renameFn?: (src: string, dst: string) => void | Promise<void>
    backoffMs?: readonly number[]
  }
): Promise<void> {
  const renameFn = opts?.renameFn ?? ((a, b) => fs.promises.rename(a, b))
  const backoffMs = opts?.backoffMs ?? AV_RENAME_BACKOFF_MS
  try {
    await renameWithAvRetry(tempDir, targetDir, renameFn, backoffMs)
  } catch (err: any) {
    if (String(err?.code || '') !== 'EXDEV') {
      throw err
    }
    try {
      await fs.promises.cp(tempDir, targetDir, { recursive: true, force: true })
    } catch (cpErr) {
      await chmodAndRemoveRecursive(targetDir).catch(() => {})
      throw cpErr
    }
    await chmodAndRemoveRecursive(tempDir).catch(() => {})
  }
}

/**
 * 替换既有目录（三步交换：target -> old -> tempDir -> target -> best-effort rm old；
 * 第二步失败立即回滚 old -> target；回滚失败时置 canDeleteOld=false 保护唯一恢复副本）
 */
export async function replaceDirectory(
  tempDir: string,
  targetDir: string,
  opts?: {
    renameFn?: (src: string, dst: string) => void | Promise<void>
    backoffMs?: readonly number[]
  }
): Promise<void> {
  let targetExists = false
  try {
    await fs.promises.lstat(targetDir)
    targetExists = true
  } catch {
    targetExists = false
  }
  if (!targetExists) {
    await installNewDirectory(tempDir, targetDir, opts)
    return
  }

  const renameFn = opts?.renameFn ?? ((a, b) => fs.promises.rename(a, b))
  const backoffMs = opts?.backoffMs ?? AV_RENAME_BACKOFF_MS
  const oldPath = `${targetDir}.old-${randomHex8()}`
  let canDeleteOld = true

  await renameWithAvRetry(targetDir, oldPath, renameFn, backoffMs)
  try {
    await installNewDirectory(tempDir, targetDir, { renameFn, backoffMs })
  } catch (step2Err) {
    // 先清理可能残留的半成品 targetDir，再尝试将 oldPath 回滚回 targetDir
    await chmodAndRemoveRecursive(targetDir).catch(() => {})
    try {
      await renameWithAvRetry(oldPath, targetDir, renameFn, backoffMs)
      canDeleteOld = false
    } catch (rollbackErr: any) {
      canDeleteOld = false
      throw createArchiveError(
        'ERR_REPLACE_DIR_ROLLBACK_FAILED',
        `替换目录失败且回滚旧副本失败（已保留唯一恢复副本 ${oldPath}）: ${rollbackErr?.message ?? rollbackErr}`,
        {
          terminal: true,
          oldPath,
          targetPath: targetDir
        }
      )
    }
    throw step2Err
  } finally {
    if (canDeleteOld) {
      // 仅在替换成功后且允许删除旧副本时执行 best-effort 清理，绝不覆盖原始异常
      try {
        await fs.promises.lstat(oldPath)
        await chmodAndRemoveRecursive(oldPath)
      } catch (cleanErr: any) {
        if (String(cleanErr?.code || '') !== 'ENOENT') {
          logger.error(
            LogCategory.SYSTEM,
            `[ArchiveExtractSafe] 清理已替换旧目录失败 (${oldPath}):`,
            cleanErr
          )
        }
      }
    }
  }
}

function buildSanitizedPsEnv(archivePath: string, destDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'psmodulepath') continue
    if (v !== undefined) env[k] = v
  }
  env.FF_ARCHIVE = archivePath
  env.FF_DEST = destDir
  return env
}

const PS_FALLBACK_EXTRACT_SCRIPT = [
  '$OutputEncoding = [Text.Encoding]::UTF8',
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Add-Type -AssemblyName System.IO.Compression.FileSystem',
  "  $destRoot = [IO.Path]::GetFullPath($env:FF_DEST).TrimEnd('\\')",
  '  $zip = [System.IO.Compression.ZipFile]::OpenRead($env:FF_ARCHIVE)',
  '  try {',
  '    foreach ($e in $zip.Entries) {',
  "      if ($null -eq $e.PSObject.Properties['ExternalAttributes']) {",
  "        [Console]::Error.WriteLine('ARCHIVE_PS_EXTERNAL_ATTRIBUTES_MISSING: ZipArchiveEntry 缺少 ExternalAttributes 属性，回退不支持')",
  '        exit 1',
  '      }',
  '      $name = $e.FullName',
  "      if ($name -match '[^\\x00-\\x7F]') {",
  '        [Console]::Error.WriteLine("ARCHIVE_NON_ASCII_PS_FALLBACK: 非 ASCII 条目名回退不支持: $name")',
  '        exit 1',
  '      }',
  '      $extAttr = [int]$e.ExternalAttributes',
  '      if (((($extAttr -shr 16) -band 0xF000)) -eq 0xA000 -or (($extAttr -band 0x0400) -ne 0)) {',
  '        [Console]::Error.WriteLine("ERR_ARCHIVE_UNSAFE_ENTRY: 禁止符号链接或重解析点: $name")',
  '        exit 1',
  '      }',
  "      if ($name.StartsWith('/') -or $name.StartsWith('\\') -or $name.Contains(':')) {",
  '        [Console]::Error.WriteLine("ERR_ARCHIVE_PATH_VIOLATION: 非法路径: $name")',
  '        exit 1',
  '      }',
  "      $norm = $name.Replace('\\', '/')",
  "      $segs = $norm.Split('/')",
  '      foreach ($s in $segs) {',
  "        if ($s -eq '..') {",
  '          [Console]::Error.WriteLine("ERR_ARCHIVE_PATH_VIOLATION: 路径穿越: $name")',
  '          exit 1',
  '        }',
  '      }',
  "      $full = [IO.Path]::GetFullPath((Join-Path $destRoot $name)).TrimEnd('\\')",
  '      if ($full.Length -gt 240) {',
  '        [Console]::Error.WriteLine("ARCHIVE_PATH_TOO_LONG: 目标路径超限 ($($full.Length) > 240): $name")',
  '        exit 1',
  '      }',
  "      if (-not ($full.Equals($destRoot, [StringComparison]::OrdinalIgnoreCase) -or $full.StartsWith($destRoot + '\\', [StringComparison]::OrdinalIgnoreCase))) {",
  '        [Console]::Error.WriteLine("ERR_ARCHIVE_PATH_VIOLATION: 目标越界: $name")',
  '        exit 1',
  '      }',
  '    }',
  '  } finally {',
  '    $zip.Dispose()',
  '  }',
  '  [System.IO.Compression.ZipFile]::ExtractToDirectory($env:FF_ARCHIVE, $env:FF_DEST)',
  '  exit 0',
  '} catch {',
  '  [Console]::Error.WriteLine($_.Exception.ToString())',
  '  exit 1',
  '}'
].join('\n')

async function runWriteProbe(parentDir: string, probeBaseName: string): Promise<void> {
  const probePath = path.join(parentDir, `${probeBaseName}.probe-${randomHex8()}`)
  try {
    await fs.promises.writeFile(probePath, Buffer.from([0x20]))
  } catch (err: any) {
    throw createArchiveError(
      'ERR_ARCHIVE_PROBE_FAILED',
      `外置写探针失败 (${err?.code || err?.message || err})`,
      { terminal: true }
    )
  } finally {
    await fs.promises.unlink(probePath).catch(() => {})
  }
}

async function cleanupTempOrOrphan(tempDir: string): Promise<void> {
  try {
    await fs.promises.lstat(tempDir)
  } catch {
    return
  }
  try {
    await chmodAndRemoveRecursive(tempDir)
  } catch {
    const orphanPath = `${tempDir}.orphan-${randomHex8()}`
    await fs.promises.rename(tempDir, orphanPath).catch(() => {})
  }
}

/**
 * 统一异步安全归档解压纯函数（Electron 主进程严禁 spawnSync/execSync）
 */
export async function extractArchiveSafe(
  archivePath: string,
  targetDir: string,
  options?: ExtractArchiveSafeOptions
): Promise<void> {
  const platform = options?.platform ?? process.platform
  const spawnFn = options?.spawnFn ?? spawnCommandWithTimeout
  const resolveTar = options?.resolveWinTarExe ?? (() => resolveWinTarExe())
  const resolvePs = options?.resolveWinPowerShellExe ?? (() => resolveWinPowerShellExe())

  const archiveStatBefore = await fs.promises.stat(archivePath)
  const defaultTimeoutMs = Math.max(
    300_000,
    Math.ceil(archiveStatBefore.size / (2 * 1024 * 1024)) * 1000
  )
  const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs

  const parentDir = path.dirname(path.resolve(targetDir))
  await fs.promises.mkdir(parentDir, { recursive: true })

  // 1. 外置 1 字节写探针（在 tempDir 外部同卷兄弟路径执行并立即删除，绝不污染提取根计数）
  const baseName = path.basename(path.resolve(targetDir))
  await runWriteProbe(parentDir, baseName)

  const lowerArchive = archivePath.toLowerCase()
  const isZip = lowerArchive.endsWith('.zip')
  const isTarGz = lowerArchive.endsWith('.tar.gz') || lowerArchive.endsWith('.tgz')
  if (!isZip && !isTarGz) {
    throw createArchiveError(
      'ERR_ARCHIVE_UNSAFE_ENTRY',
      `不支持的归档格式: ${path.basename(archivePath)}`,
      { terminal: true, deterministicDefect: true }
    )
  }

  let tempDir = path.join(parentDir, `${baseName}.tmp-${randomHex8()}`)
  await fs.promises.mkdir(tempDir, { recursive: true })

  let installed = false
  try {
    let entries: ArchiveEntryInfo[] = []
    let expectedEntryCount = 0
    let declaredTotalBytes = 0n

    // 2. 解压前安全预检 + BigInt 磁盘空间硬校验
    if (isZip) {
      entries = await inspectZipCentralDirectory(archivePath)
      const checkRes = assertSafeArchiveEntries(entries, { platform, isZip: true })
      expectedEntryCount = checkRes.expectedEntryCount
      declaredTotalBytes = checkRes.declaredTotalBytes

      if (expectedEntryCount === 0) {
        throw createArchiveError('ERR_ARCHIVE_EMPTY_OUTPUT', 'ZIP 归档不包含任何有效文件条目', {
          terminal: true,
          deterministicDefect: true
        })
      }

      // BigInt 空间硬校验: bavail * bsize >= ceil(declaredTotalBytes * 1.1)
      if (declaredTotalBytes > 0n) {
        const statfsFn =
          options?.statfsFn ??
          (typeof fs.promises.statfs === 'function'
            ? (p: string) => fs.promises.statfs(p)
            : undefined)
        if (statfsFn) {
          const stfs = await statfsFn(parentDir)
          const availBytes = BigInt(stfs.bavail) * BigInt(stfs.bsize)
          const requiredBytes = (declaredTotalBytes * 11n + 9n) / 10n
          if (availBytes < requiredBytes) {
            throw createArchiveError(
              'ERR_ARCHIVE_DISK_INSUFFICIENT',
              `磁盘可用空间不足: avail=${availBytes.toString()} < required=${requiredBytes.toString()}`,
              { terminal: true }
            )
          }
        }
      }
    } else {
      // .tar.gz / .tgz：Windows 仅允许 System32\tar.exe，无 PS 回退
      const tarExe = platform === 'win32' ? resolveTar() : 'tar'
      if (!tarExe) {
        throw createArchiveError(
          'ERR_ARCHIVE_TAR_MISSING',
          'Windows 缺失 System32\\tar.exe，无法解压 .tar.gz（无 PowerShell 回退）',
          { terminal: true }
        )
      }
      const listRes = await spawnFn(tarExe, ['-tzvf', archivePath], {
        env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
        timeoutMs,
        platform,
        graceMs: options?.graceMs,
        killWaitMs: options?.killWaitMs
      })
      if (listRes.timedOut) {
        throw createArchiveError('ERR_ARCHIVE_TIMEOUT', `tar 预检超时 (${timeoutMs}ms)`, {
          terminal: true
        })
      }
      if (listRes.spawnError || listRes.exitCode !== 0) {
        throw createArchiveError(
          'ERR_ARCHIVE_UNSAFE_ENTRY',
          `tar 预检失败 (code=${listRes.exitCode}): ${listRes.stderr || listRes.spawnError?.message || ''}`,
          { terminal: true }
        )
      }
      entries = parseTarListOutput(listRes.stdout)
      const checkRes = assertSafeArchiveEntries(entries, { platform, isZip: false })
      expectedEntryCount = checkRes.expectedEntryCount
      if (expectedEntryCount === 0) {
        throw createArchiveError('ERR_ARCHIVE_EMPTY_OUTPUT', 'tar.gz 归档不包含任何有效文件条目', {
          terminal: true,
          deterministicDefect: true
        })
      }
    }

    // 3. 执行解压（Windows .zip 优先 System32\tar.exe，非终态失败时回退安全 PS 5.1）
    const runPsFallback = async (): Promise<void> => {
      // 重新执行完整安全预检（按 win32 / PS 回退规则）
      assertSafeArchiveEntries(entries, { platform: 'win32', isZip: true, isPsFallback: true })

      for (const e of entries) {
        const norm = normalizeArchiveEntryPath(e.rawPath, 'win32')
        if (!norm.normalized) continue
        if (/[^\x00-\x7F]/.test(e.rawPath)) {
          logger.warn(
            LogCategory.SYSTEM,
            `[ArchiveExtractSafe] PowerShell 5.1 回退不支持非 ASCII 条目名，拒绝解压: ${e.rawPath}`
          )
          throw createArchiveError(
            'ARCHIVE_NON_ASCII_PS_FALLBACK',
            `PowerShell 5.1 回退不支持非 ASCII 条目名: ${e.rawPath}`,
            { terminal: true, deterministicDefect: false }
          )
        }
        const projectedLen = path.resolve(tempDir, norm.normalized).length
        if (projectedLen > PS_FALLBACK_MAX_PATH_LENGTH) {
          logger.warn(
            LogCategory.SYSTEM,
            `[ArchiveExtractSafe] PowerShell 5.1 回退路径长度超限 (${projectedLen} > ${PS_FALLBACK_MAX_PATH_LENGTH}): ${norm.normalized}`
          )
          throw createArchiveError(
            'ARCHIVE_PATH_TOO_LONG',
            `PowerShell 5.1 回退目标路径超限 (${projectedLen} > ${PS_FALLBACK_MAX_PATH_LENGTH})`,
            { terminal: true, deterministicDefect: false }
          )
        }
      }

      const psExe = resolvePs()
      const psEnv = buildSanitizedPsEnv(archivePath, tempDir)
      const psRes = await spawnFn(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          PS_FALLBACK_EXTRACT_SCRIPT
        ],
        {
          env: psEnv,
          timeoutMs,
          platform,
          graceMs: options?.graceMs,
          killWaitMs: options?.killWaitMs
        }
      )
      if (psRes.timedOut) {
        throw createArchiveError(
          'ERR_ARCHIVE_TIMEOUT',
          `PowerShell 回退解压超时 (${timeoutMs}ms)`,
          {
            terminal: true
          }
        )
      }
      if (psRes.spawnError || psRes.exitCode !== 0) {
        const errOut = psRes.stderr || psRes.spawnError?.message || ''
        if (errOut.includes('ARCHIVE_NON_ASCII_PS_FALLBACK')) {
          throw createArchiveError('ARCHIVE_NON_ASCII_PS_FALLBACK', errOut, {
            terminal: true,
            deterministicDefect: false
          })
        }
        if (errOut.includes('ARCHIVE_PS_EXTERNAL_ATTRIBUTES_MISSING')) {
          logger.warn(
            LogCategory.SYSTEM,
            '[ArchiveExtractSafe] PowerShell 5.1 回退不支持：ZipArchiveEntry 缺少 ExternalAttributes 属性'
          )
          throw createArchiveError('ARCHIVE_PS_EXTERNAL_ATTRIBUTES_MISSING', errOut, {
            terminal: true,
            deterministicDefect: false
          })
        }
        throw createArchiveError(
          'ERR_ARCHIVE_UNSAFE_ENTRY',
          `PowerShell 回退解压失败 (code=${psRes.exitCode}): ${errOut}`,
          { terminal: true }
        )
      }
    }

    if (platform === 'win32' && isZip) {
      const tarExe = resolveTar()
      let usedFallback = false
      if (tarExe) {
        const tarRes = await spawnFn(tarExe, ['-xf', archivePath, '-C', tempDir], {
          env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
          timeoutMs,
          platform,
          graceMs: options?.graceMs,
          killWaitMs: options?.killWaitMs
        })
        if (tarRes.timedOut) {
          throw createArchiveError('ERR_ARCHIVE_TIMEOUT', `tar.exe 解压超时 (${timeoutMs}ms)`, {
            terminal: true
          })
        }
        const tarOk = !tarRes.spawnError && tarRes.exitCode === 0
        const tarBusiness = tarOk ? await collectBusinessFiles(tempDir) : []
        if (!tarOk || tarBusiness.length === 0) {
          logger.warn(
            LogCategory.SYSTEM,
            `[ArchiveExtractSafe] tar.exe 解压未产出有效业务文件 (exit=${tarRes.exitCode}, files=${tarBusiness.length})，清空临时目录后回退 PowerShell 5.1`
          )
          // 清空临时目录；若失败则移走并新建空目录
          try {
            await chmodAndRemoveRecursive(tempDir)
            await fs.promises.mkdir(tempDir, { recursive: true })
          } catch {
            const orphanPath = `${tempDir}.orphan-${randomHex8()}`
            await fs.promises.rename(tempDir, orphanPath).catch(() => {})
            tempDir = path.join(parentDir, `${baseName}.tmp-${randomHex8()}`)
            await fs.promises.mkdir(tempDir, { recursive: true })
          }
          usedFallback = true
          await runPsFallback()
        }
      } else {
        usedFallback = true
        await runPsFallback()
      }
      void usedFallback
    } else if (isTarGz) {
      const tarExe = platform === 'win32' ? resolveTar()! : 'tar'
      const tarRes = await spawnFn(tarExe, ['-xzf', archivePath, '-C', tempDir], {
        env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
        timeoutMs,
        platform,
        graceMs: options?.graceMs,
        killWaitMs: options?.killWaitMs
      })
      if (tarRes.timedOut) {
        throw createArchiveError('ERR_ARCHIVE_TIMEOUT', `tar 解压超时 (${timeoutMs}ms)`, {
          terminal: true
        })
      }
      if (tarRes.spawnError || tarRes.exitCode !== 0) {
        throw createArchiveError(
          'ERR_ARCHIVE_UNSAFE_ENTRY',
          `tar 解压失败 (code=${tarRes.exitCode}): ${tarRes.stderr || tarRes.spawnError?.message || ''}`,
          { terminal: true }
        )
      }
    } else {
      // POSIX .zip：macOS 走 bsdtar，Linux 走 unzip（缺失 unzip 报环境缺依赖错）
      if (platform === 'darwin') {
        const res = await spawnFn('tar', ['-xf', archivePath, '-C', tempDir], {
          env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
          timeoutMs,
          platform,
          graceMs: options?.graceMs,
          killWaitMs: options?.killWaitMs
        })
        if (res.timedOut) {
          throw createArchiveError('ERR_ARCHIVE_TIMEOUT', `bsdtar 解压超时 (${timeoutMs}ms)`, {
            terminal: true
          })
        }
        if (res.spawnError || res.exitCode !== 0) {
          throw createArchiveError(
            'ERR_ARCHIVE_UNSAFE_ENTRY',
            `bsdtar 解压失败 (code=${res.exitCode}): ${res.stderr || res.spawnError?.message || ''}`,
            { terminal: true }
          )
        }
      } else {
        const res = await spawnFn('unzip', ['-qo', archivePath, '-d', tempDir], {
          env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
          timeoutMs,
          platform,
          graceMs: options?.graceMs,
          killWaitMs: options?.killWaitMs
        })
        if (res.timedOut) {
          throw createArchiveError('ERR_ARCHIVE_TIMEOUT', `unzip 解压超时 (${timeoutMs}ms)`, {
            terminal: true
          })
        }
        if (res.spawnError?.code === 'ENOENT') {
          throw createArchiveError(
            'ERR_ARCHIVE_UNZIP_MISSING',
            'Linux 环境缺少 unzip 依赖工具，无法解压 .zip 归档',
            { terminal: true }
          )
        }
        // unzip exit 0 / 1 均进入解压后校验闭环，exit >= 2 判终态失败
        if (res.spawnError || (res.exitCode !== null && res.exitCode >= 2)) {
          throw createArchiveError(
            'ERR_ARCHIVE_UNSAFE_ENTRY',
            `unzip 解压失败 (code=${res.exitCode}): ${res.stderr || res.spawnError?.message || ''}`,
            { terminal: true }
          )
        }
      }
    }

    // 4. 校验归档在解压前后未被修改
    const archiveStatAfter = await fs.promises.stat(archivePath)
    if (
      archiveStatAfter.size !== archiveStatBefore.size ||
      archiveStatAfter.mtimeMs !== archiveStatBefore.mtimeMs
    ) {
      throw createArchiveError('ERR_ARCHIVE_MUTATED', '归档文件在解压期间发生变更', {
        terminal: true
      })
    }

    if (options?.onAfterExtractBeforeVerify) {
      await options.onAfterExtractBeforeVerify(tempDir)
    }

    // 5. 解压后落盘校验（lstat + realpath + 条目数闭合 + 业务文件非空）
    await verifyExtractedFiles(tempDir, expectedEntryCount, platform)
    const businessFiles = await collectBusinessFiles(tempDir)
    if (businessFiles.length === 0) {
      throw createArchiveError('ERR_ARCHIVE_EMPTY_OUTPUT', '归档解压后不包含任何非空常规业务文件', {
        terminal: true,
        deterministicDefect: false
      })
    }

    // 6. 原子安装或替换目标目录
    await replaceDirectory(tempDir, targetDir, {
      renameFn: options?.renameFn,
      backoffMs: options?.avBackoffMs
    })
    installed = true
  } finally {
    if (!installed) {
      await cleanupTempOrOrphan(tempDir)
    }
  }
}
