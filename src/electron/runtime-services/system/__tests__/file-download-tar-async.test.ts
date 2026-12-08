import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as iconv from 'iconv-lite'

vi.mock('electron', () => ({
  net: { fetch: vi.fn() },
  app: { getPath: () => os.tmpdir() }
}))

import { safeExtractZip } from '../file-download-service'

interface ZipEntrySpec {
  /** 条目名原始字节（便于构造 UTF-8 / 无 0x7075 的 CP936 边界用例） */
  nameBuf: Buffer
  /** 通用标志位（0x0800 表示 UTF-8 EFS；0x0000 表示传统无 UTF-8 标志） */
  flags?: number
  /** 可选 Extra Field 字节（例如 0x7075 Info-ZIP Unicode Path） */
  extraBuf?: Buffer
  content: string
}

function calcCrc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildInfoZipUnicodePathExtra(rawNameBuf: Buffer, unicodePath: string): Buffer {
  const unicodeBytes = Buffer.from(unicodePath, 'utf8')
  const dataSize = 1 + 4 + unicodeBytes.length
  const extra = Buffer.alloc(4 + dataSize)
  extra.writeUInt16LE(0x7075, 0)
  extra.writeUInt16LE(dataSize, 2)
  extra.writeUInt8(1, 4) // version = 1
  extra.writeUInt32LE(calcCrc32(rawNameBuf), 5)
  unicodeBytes.copy(extra, 9)
  return extra
}

/**
 * 构造最小合法 STORE ZIP（支持重复条目、自定义编码字节、0x7075 扩展字段与通用位标志），
 * 用于验证 safeExtractZip 收敛至 unzipper 单通道后的 LWW 覆盖、0x7075/CP936/UTF-8 编码与防 ZipSlip 门禁。
 */
function buildRawZip(entries: ZipEntrySpec[]): Buffer {
  const localHeaders: Buffer[] = []
  const centralHeaders: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = entry.nameBuf
    const extraBuf = entry.extraBuf ?? Buffer.alloc(0)
    const flags = entry.flags ?? 0x0800
    const dataBuf = Buffer.from(entry.content, 'utf8')
    const crc = calcCrc32(dataBuf)

    const local = Buffer.alloc(30 + nameBuf.length + extraBuf.length + dataBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(0, 8) // STORE
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(extraBuf.length, 28)
    nameBuf.copy(local, 30)
    extraBuf.copy(local, 30 + nameBuf.length)
    dataBuf.copy(local, 30 + nameBuf.length + extraBuf.length)
    localHeaders.push(local)

    const central = Buffer.alloc(46 + nameBuf.length + extraBuf.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(dataBuf.length, 20)
    central.writeUInt32LE(dataBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(extraBuf.length, 30)
    central.writeUInt32LE(offset, 42)
    nameBuf.copy(central, 46)
    extraBuf.copy(central, 46 + nameBuf.length)
    centralHeaders.push(central)

    offset += local.length
  }

  const centralBuf = Buffer.concat(centralHeaders)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localHeaders, centralBuf, eocd])
}

describe('#86 safeExtractZip unzipper 单通道解压、编码边界与安全门禁', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-unzipper-single-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  })

  it('含重复条目的 zip 由 unzipper 单通道顺序解压，后写覆盖 (LWW) 结果一致', async () => {
    const zipPath = path.join(tmpDir, 'dup.zip')
    const destDir = path.join(tmpDir, 'out')
    const zipBuf = buildRawZip([
      { nameBuf: Buffer.from('hello.txt', 'utf8'), content: 'first-version' },
      { nameBuf: Buffer.from('hello.txt', 'utf8'), content: 'second-version' }
    ])
    fs.writeFileSync(zipPath, zipBuf)

    await safeExtractZip(zipPath, destDir)

    const extracted = fs.readFileSync(path.join(destDir, 'hello.txt'), 'utf8')
    expect(extracted).toBe('second-version')
  })

  it('EFS=0 且携带 0x7075 (Info-ZIP Unicode Path) 的非中文 Unicode 文件名优先采用 UTF-8 路径落盘', async () => {
    const zipPath = path.join(tmpDir, 'unicode-7075.zip')
    const destDir = path.join(tmpDir, 'out-7075')
    const fallbackBytes = Buffer.from('cafe/doc_fallback.txt', 'ascii')
    const unicodePath = 'café/日本語-документ.txt'
    const extraBuf = buildInfoZipUnicodePathExtra(fallbackBytes, unicodePath)
    const zipBuf = buildRawZip([
      { nameBuf: fallbackBytes, flags: 0x0000, extraBuf, content: 'unicode-7075-payload' }
    ])
    fs.writeFileSync(zipPath, zipBuf)

    await safeExtractZip(zipPath, destDir)

    const extracted = fs.readFileSync(path.join(destDir, 'café', '日本語-документ.txt'), 'utf8')
    expect(extracted).toBe('unicode-7075-payload')
    expect(fs.existsSync(path.join(destDir, 'cafe', 'doc_fallback.txt'))).toBe(false)
  })

  it('无 0x7075 扩展且未置 UTF-8 标志 (flags=0) 的 CP936/GBK 中文条目名正确解码落盘', async () => {
    const zipPath = path.join(tmpDir, 'cp936.zip')
    const destDir = path.join(tmpDir, 'out-cp936')
    const gbkName = iconv.encode('目录/中文说明.txt', 'cp936')
    const zipBuf = buildRawZip([{ nameBuf: gbkName, flags: 0x0000, content: 'gbk-payload' }])
    fs.writeFileSync(zipPath, zipBuf)

    await safeExtractZip(zipPath, destDir)

    const extracted = fs.readFileSync(path.join(destDir, '目录', '中文说明.txt'), 'utf8')
    expect(extracted).toBe('gbk-payload')
  })

  it('ZipSlip 越界路径条目被 safeResolveZipEntry 严格拦截且不落盘', async () => {
    const zipPath = path.join(tmpDir, 'zipslip.zip')
    const destDir = path.join(tmpDir, 'out-safe')
    const zipBuf = buildRawZip([
      { nameBuf: Buffer.from('../escaped.txt', 'utf8'), content: 'evil' }
    ])
    fs.writeFileSync(zipPath, zipBuf)

    await expect(safeExtractZip(zipPath, destDir)).rejects.toThrow()
    expect(fs.existsSync(path.join(tmpDir, 'escaped.txt'))).toBe(false)
  })

  it('损坏归档直接抛错且清理临时过渡目录', async () => {
    const corruptZipPath = path.join(tmpDir, 'corrupt.zip')
    const destDir = path.join(tmpDir, 'out-fail')
    fs.writeFileSync(corruptZipPath, Buffer.from('not-a-valid-zip-archive'))

    await expect(safeExtractZip(corruptZipPath, destDir)).rejects.toThrow()
    const leftovers = fs.readdirSync(tmpDir).filter(name => name.includes('.tmp-'))
    expect(leftovers).toHaveLength(0)
  })

  it('源码已收敛至 unzipper 单通道，无 adm-zip、tar 回退与 execFileSync 残留', () => {
    const dir = path.join(__dirname, '../file-download-service')
    const files = [
      path.join(__dirname, '../file-download-service.ts'),
      ...fs
        .readdirSync(dir)
        .filter(f => f.endsWith('.ts'))
        .map(f => path.join(dir, f))
    ]
    const src = files.map(f => fs.readFileSync(f, 'utf8')).join('\n')
    expect(src).not.toContain('adm-zip')
    expect(src).not.toContain('execFileSync')
    expect(src).not.toContain("childProcess.execFile(\n            'tar'")
    expect(src).toContain("import('unzipper')")
  })
})
