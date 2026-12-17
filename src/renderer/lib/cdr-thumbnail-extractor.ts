/**
 * CorelDRAW X4+ (.cdr) ZIP 容器内嵌缩略图轻量提取器
 *
 * 提取优先级：
 * 1. content/thumbnails/thumbnail.png
 * 2. metadata/thumbnails/thumbnail.png
 * 3. metadata/thumbnails/thumbnail.bmp
 * 4. metadata/thumbnails/page1.bmp
 * 5. 任意包含 thumbnail 且后缀为 .png/.bmp/.jpg/.jpeg 的条目
 */

export interface CdrThumbnailResult {
  bytes: Uint8Array
  mimeType: string
  entryName: string
}

const MAX_ZIP_ENTRIES = 512
const MAX_THUMB_BYTES = 16 * 1024 * 1024

async function inflateRawBounded(input: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not available')
  }
  const stream = new DecompressionStream('deflate-raw')
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()

  const writePromise = (async () => {
    try {
      await writer.write(
        input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer
      )
      await writer.close()
    } catch {
      // ignore if canceled
    }
  })()

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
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
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

function getThumbPriority(lowerName: string): number {
  if (lowerName === 'content/thumbnails/thumbnail.png') return 1
  if (lowerName === 'metadata/thumbnails/thumbnail.png') return 2
  if (lowerName === 'metadata/thumbnails/thumbnail.bmp') return 3
  if (lowerName === 'metadata/thumbnails/page1.bmp') return 4
  if (
    lowerName.includes('thumbnail') &&
    (lowerName.endsWith('.png') ||
      lowerName.endsWith('.bmp') ||
      lowerName.endsWith('.jpg') ||
      lowerName.endsWith('.jpeg'))
  ) {
    return 5
  }
  return 999
}

function guessMime(lowerName: string): string {
  if (lowerName.endsWith('.png')) return 'image/png'
  if (lowerName.endsWith('.bmp')) return 'image/bmp'
  return 'image/jpeg'
}

export async function extractCdrThumbnailFromBuffer(
  bytes: Uint8Array
): Promise<CdrThumbnailResult | null> {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    return null
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const searchStart = Math.max(0, bytes.length - 65557)
  let eocdOffset = -1
  for (let i = bytes.length - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) return null

  const totalEntries = Math.min(view.getUint16(eocdOffset + 10, true), MAX_ZIP_ENTRIES)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  const decoder = new TextDecoder('utf-8')

  let best: {
    priority: number
    name: string
    method: number
    compSize: number
    uncompSize: number
    localHdrOff: number
  } | null = null

  let pos = cdOffset
  for (let i = 0; i < totalEntries && pos + 46 <= bytes.length; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break
    const method = view.getUint16(pos + 10, true)
    const compSize = view.getUint32(pos + 20, true)
    const uncompSize = view.getUint32(pos + 24, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const localHdrOff = view.getUint32(pos + 42, true)

    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen))
    pos += 46 + nameLen + extraLen + commentLen

    const lower = name.toLowerCase()
    const priority = getThumbPriority(lower)
    if (priority < 999 && uncompSize <= MAX_THUMB_BYTES && (method === 0 || method === 8)) {
      if (!best || priority < best.priority) {
        best = { priority, name, method, compSize, uncompSize, localHdrOff }
      }
    }
  }

  if (!best) return null
  if (
    best.localHdrOff + 30 > bytes.length ||
    view.getUint32(best.localHdrOff, true) !== 0x04034b50
  ) {
    return null
  }

  const lNameLen = view.getUint16(best.localHdrOff + 26, true)
  const lExtraLen = view.getUint16(best.localHdrOff + 28, true)
  const dataStart = best.localHdrOff + 30 + lNameLen + lExtraLen
  if (dataStart + best.compSize > bytes.length) return null

  const rawSlice = bytes.subarray(dataStart, dataStart + best.compSize)
  const decoded = best.method === 0 ? rawSlice : await inflateRawBounded(rawSlice, MAX_THUMB_BYTES)
  if (decoded.byteLength === 0) return null

  return {
    bytes: decoded,
    mimeType: guessMime(best.name.toLowerCase()),
    entryName: best.name
  }
}
