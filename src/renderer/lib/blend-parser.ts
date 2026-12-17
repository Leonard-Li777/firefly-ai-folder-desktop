/**
 * Blender (.blend / .blend1) 二进制文件头、DNA 块统计与内嵌 TEST 缩略图解析器
 *
 * 支持格式：
 * - 未压缩（头部魔数 "BLENDER"）
 * - Gzip 压缩（0x1F 0x8B，Blender 2.x/3.x 经典压缩）
 * - Zstd 压缩（0x28 0xB5 0x2F 0xFD，Blender 3.0+ 默认压缩）
 *
 * 安全防护：
 * - 流式解压严格限制最大输出字节（MAX_DECOMPRESSED_BYTES），防止压缩炸弹 OOM
 * - TEST 缩略图宽高与像素字节严格限幅（<= 2048x2048，<= 16MB）
 * - 块遍历上限（MAX_BLOCKS），防止损坏文件死循环
 */

import { extractBlendScene3D, type BlendRawBlock, type BlendScene3D } from './blend-mesh-extractor'

export type { BlendScene3D } from './blend-mesh-extractor'

export type BlendCompression = 'none' | 'gzip' | 'zstd'

export interface BlendThumbnail {
  width: number
  height: number
  /** 标准从上到下排列的 RGBA 像素数据，长度 === width * height * 4 */
  rgba: Uint8ClampedArray
}

export interface BlendBlockCounts {
  SC: number // Scenes
  OB: number // Objects
  ME: number // Meshes
  MA: number // Materials
  TE: number // Textures
  CA: number // Cameras
  LA: number // Lights / Lamps
  WO: number // Worlds
  IM: number // Images
  AR: number // Armatures
  TX: number // Texts / Scripts
  GR: number // Collections / Groups
}

export interface BlendParseResult {
  /** 格式化后的 Blender 版本号，如 "2.52"、"4.2" */
  version: string
  /** 头部原始 3 字节版本字符串，如 "252" */
  rawVersion: string
  /** 指针位宽：32 或 64 */
  pointerSize: 32 | 64
  /** 字节序 */
  endianness: 'little' | 'big'
  /** 压缩格式 */
  compression: BlendCompression
  /** 原始磁盘文件大小（字节） */
  compressedSize: number
  /** 解压后解析到的字节大小 */
  decompressedSize: number
  /** 是否因超过安全预算而截断解压/扫描 */
  truncated: boolean
  /** 扫描到的总文件块数 */
  totalBlocks: number
  /** 常见场景资产块计数 */
  blockCounts: BlendBlockCounts
  /** 内嵌 TEST 缩略图（若文件未包含则为 null） */
  thumbnail: BlendThumbnail | null
  /** 通过 SDNA 提取的交互式 3D 网格场景（若无网格则为 null） */
  scene3d: BlendScene3D | null
  /** 若 zstd 解压不可用时的降级说明 */
  notice?: string
}

const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024 // 64 MiB
const MAX_BLOCKS = 100_000
const MAX_THUMB_DIM = 2048
const MAX_THUMB_BYTES = 16 * 1024 * 1024 // 16 MiB

const TRACKED_CODES = new Set<keyof BlendBlockCounts>([
  'SC',
  'OB',
  'ME',
  'MA',
  'TE',
  'CA',
  'LA',
  'WO',
  'IM',
  'AR',
  'TX',
  'GR'
])

function createEmptyBlockCounts(): BlendBlockCounts {
  return {
    SC: 0,
    OB: 0,
    ME: 0,
    MA: 0,
    TE: 0,
    CA: 0,
    LA: 0,
    WO: 0,
    IM: 0,
    AR: 0,
    TX: 0,
    GR: 0
  }
}

export function detectBlendCompression(bytes: Uint8Array): BlendCompression | 'unknown' {
  if (bytes.length >= 7) {
    if (
      bytes[0] === 0x42 && // B
      bytes[1] === 0x4c && // L
      bytes[2] === 0x45 && // E
      bytes[3] === 0x4e && // N
      bytes[4] === 0x44 && // D
      bytes[5] === 0x45 && // E
      bytes[6] === 0x52 // R
    ) {
      return 'none'
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return 'gzip'
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x28 &&
    bytes[1] === 0xb5 &&
    bytes[2] === 0x2f &&
    bytes[3] === 0xfd
  ) {
    return 'zstd'
  }
  return 'unknown'
}

/**
 * 使用标准 DecompressionStream 流式解压 gzip，并严格限制最大输出字节数。
 */
async function decompressGzipBounded(
  input: Uint8Array,
  maxBytes: number
): Promise<{ data: Uint8Array; truncated: boolean }> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not available in this runtime')
  }

  const stream = new DecompressionStream('gzip')
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()

  // 写入与读取并发执行，避免大缓冲阻塞
  const writePromise = (async () => {
    try {
      await writer.write(
        input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer
      )
      await writer.close()
    } catch {
      // 若读取端因超限主动取消，写入端报错属预期行为
    }
  })()

  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue

      const remaining = maxBytes - total
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        truncated = true
        try {
          await reader.cancel()
        } catch {
          // ignore
        }
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    await writePromise
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { data: out, truncated }
}

/**
 * 尝试使用 @bokuweb/zstd-wasm 解压 zstd 数据（仅对合理大小的输入调用）。
 */
async function tryDecompressZstd(
  input: Uint8Array,
  maxBytes: number
): Promise<{ data: Uint8Array; truncated: boolean } | null> {
  if (input.byteLength > maxBytes) {
    return null
  }
  try {
    const zstd = await import('@bokuweb/zstd-wasm')
    if (typeof zstd.init === 'function') {
      await zstd.init()
    }
    if (typeof zstd.decompress === 'function') {
      const raw = zstd.decompress(input)
      if (raw.byteLength > maxBytes) {
        return { data: raw.subarray(0, maxBytes), truncated: true }
      }
      return { data: raw, truncated: false }
    }
  } catch {
    // WASM 加载失败时由调用方优雅降级
  }
  return null
}

function formatBlenderVersion(rawVersion: string): string {
  const clean = rawVersion.replace(/[^0-9]/g, '')
  if (clean.length === 3) {
    return `${clean[0]}.${clean.slice(1)}`
  }
  return rawVersion.trim() || 'Unknown'
}

function readBlockCode(bytes: Uint8Array, offset: number): string {
  let code = ''
  for (let i = 0; i < 4; i++) {
    const ch = bytes[offset + i]
    if (ch === 0) break
    code += String.fromCharCode(ch)
  }
  return code
}

/**
 * 解析未压缩的 Blender 二进制字节流。
 */
export function parseUncompressedBlend(
  bytes: Uint8Array,
  meta: {
    compression: BlendCompression
    compressedSize: number
    truncated: boolean
  }
): BlendParseResult {
  if (bytes.length < 12) {
    throw new Error('Invalid .blend file: header too short')
  }

  const magic = String.fromCharCode(
    bytes[0],
    bytes[1],
    bytes[2],
    bytes[3],
    bytes[4],
    bytes[5],
    bytes[6]
  )
  if (magic !== 'BLENDER') {
    throw new Error(`Invalid .blend header magic: ${magic}`)
  }

  const ptrByte = bytes[7]
  const endianByte = bytes[8]
  let ptrBytes: 4 | 8
  if (ptrByte === 0x5f) {
    // '_'
    ptrBytes = 4
  } else if (ptrByte === 0x2d) {
    // '-'
    ptrBytes = 8
  } else {
    throw new Error(`Invalid .blend pointer size marker: 0x${ptrByte.toString(16)}`)
  }

  let littleEndian: boolean
  if (endianByte === 0x76) {
    // 'v'
    littleEndian = true
  } else if (endianByte === 0x56) {
    // 'V'
    littleEndian = false
  } else {
    throw new Error(`Invalid .blend endianness marker: 0x${endianByte.toString(16)}`)
  }

  const rawVersion = String.fromCharCode(bytes[9], bytes[10], bytes[11])
  const version = formatBlenderVersion(rawVersion)

  // File-block header: code(4) + size(4) + old_addr(ptrBytes) + sdna_index(4) + count(4)
  const blockHdrLen = 4 + 4 + ptrBytes + 4 + 4
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const blockCounts = createEmptyBlockCounts()
  const rawBlocks: BlendRawBlock[] = []
  let totalBlocks = 0
  let thumbnail: BlendThumbnail | null = null
  let offset = 12

  while (offset + blockHdrLen <= bytes.length && totalBlocks < MAX_BLOCKS) {
    const code = readBlockCode(bytes, offset)
    const size = view.getUint32(offset + 4, littleEndian)
    const oldAddr =
      ptrBytes === 8
        ? view.getBigUint64(offset + 8, littleEndian)
        : BigInt(view.getUint32(offset + 8, littleEndian))
    const sdnaIndex = view.getUint32(offset + 8 + ptrBytes, littleEndian)
    const count = view.getUint32(offset + 12 + ptrBytes, littleEndian)
    const dataStart = offset + blockHdrLen
    totalBlocks += 1

    if (code === 'ENDB') {
      break
    }

    if (size <= bytes.length - dataStart) {
      rawBlocks.push({
        code,
        size,
        oldAddr,
        sdnaIndex,
        count,
        dataOffset: dataStart
      })
    }

    if (TRACKED_CODES.has(code as keyof BlendBlockCounts)) {
      blockCounts[code as keyof BlendBlockCounts] += 1
    }

    if (code === 'TEST' && thumbnail === null && size >= 8 && dataStart + 8 <= bytes.length) {
      const w = view.getUint32(dataStart, littleEndian)
      const h = view.getUint32(dataStart + 4, littleEndian)
      const pixelBytes = w * h * 4
      if (
        w > 0 &&
        h > 0 &&
        w <= MAX_THUMB_DIM &&
        h <= MAX_THUMB_DIM &&
        pixelBytes <= MAX_THUMB_BYTES &&
        size - 8 >= pixelBytes &&
        dataStart + 8 + pixelBytes <= bytes.length
      ) {
        const srcStart = dataStart + 8
        const rowStride = w * 4
        const flipped = new Uint8ClampedArray(pixelBytes)
        // Blender TEST 缩略图为自底向上 RGBA 存储，需垂直翻转
        for (let y = 0; y < h; y++) {
          const srcRow = srcStart + (h - 1 - y) * rowStride
          const dstRow = y * rowStride
          flipped.set(bytes.subarray(srcRow, srcRow + rowStride), dstRow)
        }
        thumbnail = { width: w, height: h, rgba: flipped }
      }
    }

    if (size > bytes.length - dataStart) {
      break
    }
    offset = dataStart + size
  }

  let scene3d: BlendScene3D | null = null
  try {
    scene3d = extractBlendScene3D(bytes, rawBlocks, ptrBytes, littleEndian)
  } catch {
    scene3d = null
  }

  return {
    version,
    rawVersion,
    pointerSize: ptrBytes === 8 ? 64 : 32,
    endianness: littleEndian ? 'little' : 'big',
    compression: meta.compression,
    compressedSize: meta.compressedSize,
    decompressedSize: bytes.length,
    truncated: meta.truncated || totalBlocks >= MAX_BLOCKS,
    totalBlocks,
    blockCounts,
    thumbnail,
    scene3d
  }
}

/**
 * 解析任意 .blend / .blend1 二进制缓冲区（自动处理未压缩 / Gzip / Zstd）。
 */
export async function parseBlendBuffer(
  rawBytes: Uint8Array,
  options?: { maxDecompressedBytes?: number }
): Promise<BlendParseResult> {
  const maxBytes = options?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES
  const compression = detectBlendCompression(rawBytes)

  if (compression === 'none') {
    const truncated = rawBytes.byteLength > maxBytes
    const slice = truncated ? rawBytes.subarray(0, maxBytes) : rawBytes
    return parseUncompressedBlend(slice, {
      compression: 'none',
      compressedSize: rawBytes.byteLength,
      truncated
    })
  }

  if (compression === 'gzip') {
    const { data, truncated } = await decompressGzipBounded(rawBytes, maxBytes)
    return parseUncompressedBlend(data, {
      compression: 'gzip',
      compressedSize: rawBytes.byteLength,
      truncated
    })
  }

  if (compression === 'zstd') {
    const decompressed = await tryDecompressZstd(rawBytes, maxBytes)
    if (decompressed) {
      return parseUncompressedBlend(decompressed.data, {
        compression: 'zstd',
        compressedSize: rawBytes.byteLength,
        truncated: decompressed.truncated
      })
    }
    return {
      version: '3.0+',
      rawVersion: '',
      pointerSize: 64,
      endianness: 'little',
      compression: 'zstd',
      compressedSize: rawBytes.byteLength,
      decompressedSize: rawBytes.byteLength,
      truncated: true,
      totalBlocks: 0,
      blockCounts: createEmptyBlockCounts(),
      thumbnail: null,
      scene3d: null,
      notice:
        'Zstd compressed Blender scene (exceeded preview memory budget or decoder unavailable)'
    }
  }

  throw new Error('Unrecognized .blend file format')
}
