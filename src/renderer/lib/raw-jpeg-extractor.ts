/**
 * 相机 RAW 文件内嵌 JPEG 预览图提取器
 *
 * 1. Fujifilm .raf：直接按官方头格式读取偏移 84 (jpegOffset) 与 88 (jpegLength) 的完整内嵌 JPEG。
 * 2. 通用 RAW（CR2/CR3/DNG/ARW/NEF/RW2/ORF/RAF 回退）：按 JPEG 段头长度正确跳过 APP1 EXIF 区域，
 *    避免将 EXIF 内部小缩略图的 FF D9 误判为主图 EOI 导致截断失败，并挑选分辨率最大的合法 JPEG。
 */

export interface ExtractedRawJpeg {
  bytes: Uint8Array
  mimeType: 'image/jpeg'
  width?: number
  height?: number
}

const FUJIFILM_MAGIC = 'FUJIFILMCCD-RAW '

function startsWithAscii(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false
  for (let i = 0; i < text.length; i++) {
    if (bytes[i] !== text.charCodeAt(i)) return false
  }
  return true
}

/**
 * 沿 JPEG 段结构（SOI -> 各类 Marker 段 -> SOS -> EOI）解析单个完整 JPEG 区间与尺寸。
 * 正确按段长跳过 APP0-APP15 / DQT / DHT / COM 等段，不会被 APP1 EXIF 内嵌缩略图的 FF D9 截断。
 */
function parseJpegAt(
  bytes: Uint8Array,
  start: number,
  maxBytes = 24 * 1024 * 1024
): { end: number; width: number; height: number } | null {
  if (start + 4 > bytes.length) return null
  if (bytes[start] !== 0xff || bytes[start + 1] !== 0xd8 || bytes[start + 2] !== 0xff) {
    return null
  }

  const limit = Math.min(bytes.length, start + maxBytes)
  let pos = start + 2
  let width = 0
  let height = 0

  while (pos + 2 <= limit) {
    // 跳过填充 FF
    while (pos < limit && bytes[pos] === 0xff) pos++
    if (pos >= limit) return null
    const marker = bytes[pos++]

    // EOI
    if (marker === 0xd9) {
      return width > 0 && height > 0 ? { end: pos, width, height } : null
    }
    // RST0..RST7 / TEM / SOI（无长度字段）
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue
    }
    if (pos + 2 > limit) return null
    const segLen = (bytes[pos] << 8) | bytes[pos + 1]
    if (segLen < 2 || pos + segLen > limit) return null

    // SOF0 / SOF1 / SOF2（基准/扩展/渐进 DCT 帧头，提取真实宽高）
    if (
      (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) &&
      segLen >= 7 &&
      pos + 7 <= limit
    ) {
      height = (bytes[pos + 3] << 8) | bytes[pos + 4]
      width = (bytes[pos + 5] << 8) | bytes[pos + 6]
    }

    pos += segLen

    // SOS（Start of Scan）：之后为熵编码图像流，扫描至真正的 EOI (FF D9)
    if (marker === 0xda) {
      while (pos + 1 < limit) {
        if (bytes[pos] === 0xff) {
          const next = bytes[pos + 1]
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
            pos += 2
            continue
          }
          if (next === 0xd9) {
            return width > 0 && height > 0 ? { end: pos + 2, width, height } : null
          }
          // 遇到新的非填充段（例如渐进 JPEG 的后续 DHT/SOS），交回外层段循环
          break
        }
        pos++
      }
    }
  }

  return null
}

export function extractRawEmbeddedJpegFromBuffer(
  rawBytes: Uint8Array,
  extension?: string
): ExtractedRawJpeg | null {
  const ext = (extension || '').replace(/^\./, '').toLowerCase()

  // 1. Fujifilm .raf 头部直读（offset 84 = jpegOffset BE32, offset 88 = jpegLength BE32）
  if ((ext === 'raf' || startsWithAscii(rawBytes, FUJIFILM_MAGIC)) && rawBytes.length >= 92) {
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
    const jpegOff = view.getUint32(84, false)
    const jpegLen = view.getUint32(88, false)
    if (
      jpegOff >= 92 &&
      jpegLen >= 1024 &&
      jpegOff + jpegLen <= rawBytes.length &&
      rawBytes[jpegOff] === 0xff &&
      rawBytes[jpegOff + 1] === 0xd8 &&
      rawBytes[jpegOff + 2] === 0xff
    ) {
      const parsed = parseJpegAt(rawBytes, jpegOff, jpegLen + 64)
      return {
        bytes: rawBytes.subarray(jpegOff, jpegOff + jpegLen),
        mimeType: 'image/jpeg',
        width: parsed?.width,
        height: parsed?.height
      }
    }
  }

  // 2. 通用相机 RAW：扫描前 16 MiB 内所有合法 JPEG，挑选面积最大的一张
  const scanLimit = Math.min(rawBytes.length, 16 * 1024 * 1024)
  let bestStart = -1
  let bestEnd = -1
  let bestArea = 0
  let bestW = 0
  let bestH = 0

  let i = 0
  while (i + 4 < scanLimit) {
    if (rawBytes[i] === 0xff && rawBytes[i + 1] === 0xd8 && rawBytes[i + 2] === 0xff) {
      const parsed = parseJpegAt(rawBytes, i)
      if (parsed) {
        const area = parsed.width * parsed.height
        if (area > bestArea) {
          bestArea = area
          bestStart = i
          bestEnd = parsed.end
          bestW = parsed.width
          bestH = parsed.height
        }
        i = parsed.end
        continue
      }
    }
    i++
  }

  if (bestStart >= 0 && bestEnd > bestStart) {
    return {
      bytes: rawBytes.subarray(bestStart, bestEnd),
      mimeType: 'image/jpeg',
      width: bestW,
      height: bestH
    }
  }

  return null
}
