/**
 * 通用文件下载与资源解压服务 — unzipper 单通道安全解压、ZipSlip 防御与编码解码
 */

import * as fs from 'fs'
import * as path from 'path'
import { pipeline } from 'stream/promises'
import * as iconv from 'iconv-lite'
import { logger, LogCategory } from '@firefly/shared'
import { atomicDirectorySwitch } from './fs-atomics'

import type * as UnzipperNS from 'unzipper'

/**
 * 按需动态加载 unzipper 模块并兼容 CJS/ESM 命名空间包装形态，
 * 避免启动热路径求值，并作为 safeExtractZip 的唯一解压通道。
 */
async function getUnzipper(): Promise<typeof UnzipperNS> {
  const mod = (await import('unzipper')) as unknown as typeof UnzipperNS & {
    default?: typeof UnzipperNS
  }
  return mod.default && typeof mod.default.Open?.file === 'function' ? mod.default : mod
}

/**
 * 两层 Zip Slip 防御与路径解析纯函数
 *
 * @param destRoot 目标解压根目录（绝对路径）
 * @param entryName zip 包内相对条目路径
 * @returns 规范化后的安全目标物理路径
 * @throws 当检测到路径逃逸、UNC、绝对路径、Windows ADS 冒号或保留设备名时抛出异常
 */
export function safeResolveZipEntry(destRoot: string, entryName: string): string {
  // 1. 规范化路径分隔符为正斜杠，消除跨平台差异
  const normalized = entryName.replace(/\\/g, '/')

  // 空字符、绝对路径开头 (/ 或 \)、Windows 盘符 (C:)、UNC (// 或 \\) 物理拦截
  if (
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    normalized.startsWith('\\') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.startsWith('//') ||
    normalized.startsWith('\\\\') ||
    path.isAbsolute(entryName)
  ) {
    throw new Error(`SECURITY_VIOLATION: 非法绝对路径或UNC: ${entryName}`)
  }

  // 拦截 NTFS 备用数据流 Alternate Data Streams (ADS) 冒号
  if (normalized.includes(':') || entryName.includes(':')) {
    throw new Error(`SECURITY_VIOLATION: 非法ADS冒号流注入: ${entryName}`)
  }

  const resolvedRoot = path.resolve(destRoot)
  const targetPath = path.resolve(resolvedRoot, normalized)
  const relative = path.relative(resolvedRoot, targetPath)

  // 第一层：逻辑越界拦截 (Zip Slip 路径逃逸)
  // relative 必须位于 resolvedRoot 内部，不能为 '..'，也不能以 '../' 开头，且必须为相对路径
  if (
    !relative ||
    relative === '.' ||
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    relative.startsWith('../') ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`SECURITY_VIOLATION: Zip Slip 路径逃逸: ${entryName}`)
  }

  // 第二层：Windows ADS 冒号与 DOS/Windows 保留设备名拦截
  const segments = relative.split(/[\\/]/)
  const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i

  for (const seg of segments) {
    if (seg.includes(':')) {
      throw new Error(`SECURITY_VIOLATION: 非法ADS冒号流注入: ${entryName}`)
    }
    const trimmed = seg.replace(/[ .]+$/, '')
    if (WIN_RESERVED.test(seg) || WIN_RESERVED.test(trimmed)) {
      throw new Error(`SECURITY_VIOLATION: Windows保留设备名注入: ${entryName}`)
    }
  }

  return targetPath
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })

/** 计算标准 IEEE 802.3 CRC-32（用于校验 Info-ZIP 0x7075 Unicode Path 扩展字段 NameCRC32） */
function computeCrc32(buf: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * 解析 ZIP Extra Field 中的 Info-ZIP Unicode Path (0x7075)：
 * 当 Version === 1 且 NameCRC32 与 rawEntryName 的 CRC-32 一致时返回 UTF-8 路径，否则返回 null。
 */
export function parseInfoZipUnicodePathExtraField(
  extraField: Buffer | Uint8Array | undefined,
  rawEntryName: Buffer | Uint8Array
): string | null {
  if (!extraField || extraField.length < 9) return null
  const extra = Buffer.isBuffer(extraField) ? extraField : Buffer.from(extraField)
  const rawBuf = Buffer.isBuffer(rawEntryName) ? rawEntryName : Buffer.from(rawEntryName)
  const expectedCrc = computeCrc32(rawBuf)
  let offset = 0
  while (offset + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(offset)
    const dataSize = extra.readUInt16LE(offset + 2)
    const dataStart = offset + 4
    const dataEnd = dataStart + dataSize
    if (dataEnd > extra.length) break
    if (headerId === 0x7075 && dataSize >= 5) {
      const version = extra.readUInt8(dataStart)
      const nameCrc32 = extra.readUInt32LE(dataStart + 1)
      if (version === 1 && nameCrc32 === expectedCrc) {
        const unicodeBytes = extra.subarray(dataStart + 5, dataEnd)
        if (unicodeBytes.length > 0) {
          try {
            return UTF8_FATAL_DECODER.decode(unicodeBytes)
          } catch {
            return null
          }
        }
      }
    }
    offset = dataEnd
  }
  return null
}

/**
 * 从 ZIP Central Directory 轻量读取每个条目的原始 extraField（仅读取 EOCD + CD 字节，避免全文件读入内存），
 * 用于补齐 unzipper 仅解析 0x0001 ZIP64 而丢弃 0x7075 Info-ZIP Unicode Path 的缺口。
 */
async function readZipCentralDirectoryExtraFields(zipFilePath: string): Promise<Buffer[]> {
  let fh: fs.promises.FileHandle | null = null
  try {
    fh = await fs.promises.open(zipFilePath, 'r')
    const stat = await fh.stat()
    if (stat.size < 22) return []
    const tailLen = Math.min(stat.size, 65557)
    const tailBuf = Buffer.alloc(tailLen)
    await fh.read(tailBuf, 0, tailLen, stat.size - tailLen)

    const MAX_ZIP_CD_BYTES = 32 * 1024 * 1024
    let eocdPos = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20)
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i
          break
        }
      }
    }
    if (eocdPos < 0) return []

    const totalEntries = tailBuf.readUInt16LE(eocdPos + 10)
    const cdSize = tailBuf.readUInt32LE(eocdPos + 12)
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16)
    if (
      totalEntries === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff ||
      cdSize === 0 ||
      cdSize > MAX_ZIP_CD_BYTES ||
      cdOffset + cdSize > stat.size
    ) {
      return []
    }

    const cdBuf = Buffer.alloc(cdSize)
    await fh.read(cdBuf, 0, cdSize, cdOffset)

    const extras: Buffer[] = []
    let pos = 0
    while (pos + 46 <= cdBuf.length && extras.length < totalEntries) {
      if (cdBuf.readUInt32LE(pos) !== 0x02014b50) break
      const nameLen = cdBuf.readUInt16LE(pos + 28)
      const extraLen = cdBuf.readUInt16LE(pos + 30)
      const commentLen = cdBuf.readUInt16LE(pos + 32)
      const extraStart = pos + 46 + nameLen
      const extraEnd = extraStart + extraLen
      if (extraEnd > cdBuf.length) break
      extras.push(
        extraLen > 0 ? Buffer.from(cdBuf.subarray(extraStart, extraEnd)) : Buffer.alloc(0)
      )
      pos = extraEnd + commentLen
    }
    return extras
  } catch (err) {
    logger.warn(
      LogCategory.SYSTEM,
      `[Extract] 读取 ZIP Central Directory extraField 失败 (${zipFilePath}):`,
      err
    )
    return []
  } finally {
    if (fh) {
      await fh.close().catch(() => undefined)
    }
  }
}

/**
 * 依据 ZIP Extra Field (0x7075)、通用位 11 (UTF-8 flag / EFS) 与原始字节解码条目名：
 * - 优先解析 extraField 中的 0x7075 (Info-ZIP Unicode Path)，CRC 校验通过即直接采用其 UTF-8 路径；
 * - 若 flags_efs === true，直接按 UTF-8 解码；
 * - 若 flags_efs === false 且缺失 0x7075，纯 ASCII 直接 UTF-8；含非 ASCII 字节时先用严格 UTF-8 (`fatal: true`) 探测，
 *   通过且无孤立拉丁怪字符误撞（含 CJK 字符或无 `\u0080-\u024F`）时采纳 UTF-8，否则按 CP936 (GBK) 解码。
 */
export function decodeZipEntryName(entry: {
  rawEntryName?: Buffer | Uint8Array
  entryName: string
  extraField?: Buffer | Uint8Array
  header?: { flags_efs?: boolean }
}): string {
  const raw = entry.rawEntryName
  if (!raw || raw.length === 0) {
    return entry.entryName
  }
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  const unicodeFromExtra = parseInfoZipUnicodePathExtraField(entry.extraField, buf)
  if (unicodeFromExtra) {
    return unicodeFromExtra
  }
  if (entry.header?.flags_efs) {
    return buf.toString('utf8')
  }
  let isAscii = true
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 0x80) {
      isAscii = false
      break
    }
  }
  if (isAscii) {
    return buf.toString('utf8')
  }
  try {
    const utf8Text = UTF8_FATAL_DECODER.decode(buf)
    // 排除偶数 CP936 字节偶发撞入 2 字节拉丁补充区（无 CJK 却出现拉丁扩展怪字符）的情况
    const hasCjk = /[\u4E00-\u9FFF]/.test(utf8Text)
    const hasLatinExt = /[\u0080-\u024F]/.test(utf8Text)
    if (hasCjk || !hasLatinExt) {
      return utf8Text
    }
  } catch {
    // 非合法 UTF-8 字节序列，继续走 CP936
  }
  return iconv.decode(buf, 'cp936')
}

/**
 * 安全解压 zip 压缩包到目标目录
 * 采用过渡临时目录解压 + 原子 rename + 两层防逃逸检查
 */
export async function safeExtractZip(
  zipFilePath: string,
  destDir: string,
  intentsDir?: string
): Promise<void> {
  if (!fs.existsSync(zipFilePath)) {
    throw new Error(`压缩包文件不存在: ${zipFilePath}`)
  }
  const parentDir = path.dirname(destDir)
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true })
  }

  // 构建临时过渡目录
  const tmpDir = path.join(
    parentDir,
    `${path.basename(destDir)}.tmp-${Date.now()}-${Math.random().toString(36).substring(7)}`
  )
  fs.mkdirSync(tmpDir, { recursive: true })

  try {
    const unzipper = await getUnzipper()
    const directory = await unzipper.Open.file(zipFilePath)
    const cdExtraFields = await readZipCentralDirectoryExtraFields(zipFilePath)

    // 统一收敛至 unzipper 单通道：
    // 1. 顺序遍历 directory.files 天然支持重复条目（LWW 后写覆盖），无需系统 tar 子进程回退；
    // 2. 优先解析 Central Directory 0x7075 (Info-ZIP Unicode Path，CRC 校验通过直接采用 UTF-8)，
    //    仅在缺失 0x7075 且 EFS=false 时回退 pathBuffer 经 decodeZipEntryName 处理 CP936/UTF-8 编码边界；
    // 3. 每个条目落地前均经过 safeResolveZipEntry 防 ZipSlip / ADS / 设备名 / 兄弟前缀越界门禁。
    for (let entryIdx = 0; entryIdx < directory.files.length; entryIdx++) {
      const entry = directory.files[entryIdx]
      const entryAny = entry as unknown as {
        path: string
        pathBuffer?: Buffer | Uint8Array
        extraField?: Buffer | Uint8Array
        type?: string
        flags?: number
        isUnicode?: boolean
        vars?: { flags?: number }
        stream: () => NodeJS.ReadableStream
      }
      const rawFlags = entryAny.flags ?? entryAny.vars?.flags ?? 0
      const flagsEfs = Boolean((rawFlags & 0x0800) !== 0 || entryAny.isUnicode)
      const entryName = decodeZipEntryName({
        rawEntryName: entryAny.pathBuffer,
        entryName: entryAny.path,
        extraField: entryAny.extraField ?? cdExtraFields[entryIdx],
        header: { flags_efs: flagsEfs }
      })
      const targetPath = safeResolveZipEntry(tmpDir, entryName)

      if (entryAny.type === 'Directory' || entryName.endsWith('/') || entryName.endsWith('\\')) {
        fs.mkdirSync(targetPath, { recursive: true })
      } else {
        const fileDir = path.dirname(targetPath)
        if (!fs.existsSync(fileDir)) {
          fs.mkdirSync(fileDir, { recursive: true })
        }
        await pipeline(entryAny.stream(), fs.createWriteStream(targetPath))
      }
    }

    // 原子提交：通过 atomicDirectorySwitch 强化，带意图日志与 renameWithRetry
    await atomicDirectorySwitch(tmpDir, destDir, intentsDir)
  } catch (err) {
    try {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    } catch (cleanupErr) {
      logger.warn(LogCategory.SYSTEM, `[Extract] 清理临时解压目录失败 (${tmpDir}):`, cleanupErr)
    }
    throw err
  }
}
