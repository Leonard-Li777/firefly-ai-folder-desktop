/**
 * EPS (Encapsulated PostScript) 轻量级纯前端解析与图像提取器
 *
 * 支持：
 * 1. Photoshop EPS `%ImageData:` + `beginimage` 高清位图流解码（ASCII85 / ASCIIHex / Binary / Grayscale / RGB / CMYK / Row-Planar & Pixel-Interleaved）
 * 2. XMP `<xmpGImg:image>` 内嵌 JPEG 缩略图提取（Illustrator / Adobe 套件导出）
 * 3. DOS EPS 二进制头（`C5 D0 D3 C6`）自动定位 PostScript 正文区
 * 4. DSC 头部元信息提取（`%%Creator`、`%%Title`、`%%CreationDate`、`%%BoundingBox`）
 */

export interface EpsRasterImage {
  width: number
  height: number
  rgba: Uint8ClampedArray
}

export interface EpsVectorLayer {
  /** 已缩放到画布像素坐标（Y 向下）的 SVG path `d` 字符串 */
  pathData: string
  /** 填充颜色 CSS（如 rgb(0, 0, 0)） */
  fillCss: string
}

export interface EpsParseResult {
  creator?: string
  title?: string
  creationDate?: string
  boundingBox?: [number, number, number, number]
  fileSize: number
  colorMode?: string
  /** 解码得到的高清 RGBA 位图（如 Photoshop EPS %ImageData） */
  raster: EpsRasterImage | null
  /** Photoshop Vector EPS 附带的矢量蒙版图层（gsave % Clipping gsave + beginimage） */
  vectorLayers: EpsVectorLayer[]
  /** XMP 内嵌 JPEG data URL（若无高清位图时回退） */
  xmpThumbnailDataUrl: string | null
}

const MAX_DIM = 8192
const MAX_PIXEL_BYTES = 64 * 1024 * 1024 // 64 MiB

function decodeLatin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  const safeEnd = Math.min(bytes.length, end)
  const chunkSize = 0x8000
  const parts: string[] = []
  for (let i = start; i < safeEnd; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, safeEnd))
    let s = ''
    for (let j = 0; j < sub.length; j++) {
      s += String.fromCharCode(sub[j])
    }
    parts.push(s)
  }
  return parts.join('')
}

function findAsciiSubarray(haystack: Uint8Array, needle: string, fromOffset = 0): number {
  const nLen = needle.length
  if (nLen === 0 || fromOffset + nLen > haystack.length) return -1
  const first = needle.charCodeAt(0)
  const limit = haystack.length - nLen
  for (let i = fromOffset; i <= limit; i++) {
    if (haystack[i] !== first) continue
    let matched = true
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle.charCodeAt(j)) {
        matched = false
        break
      }
    }
    if (matched) return i
  }
  return -1
}

/**
 * 解码 PostScript ASCII85 (Base85) 数据流，直到遇到 `~>` 或填满 expectedBytes。
 */
export function decodeAscii85(
  bytes: Uint8Array,
  startOffset: number,
  expectedBytes: number
): Uint8Array {
  const out = new Uint8Array(expectedBytes)
  let outPos = 0
  let tuple = 0
  let count = 0

  for (let i = startOffset; i < bytes.length && outPos < expectedBytes; i++) {
    const ch = bytes[i]
    // 跳过空白字符
    if (ch <= 0x20) continue
    // 结束标记 `~>`
    if (ch === 0x7e) {
      break
    }
    // 'z' 缩写表示 4 个 0 字节
    if (ch === 0x7a && count === 0) {
      for (let k = 0; k < 4 && outPos < expectedBytes; k++) {
        out[outPos++] = 0
      }
      continue
    }
    if (ch < 0x21 || ch > 0x75) {
      // 非法字符，忽略或中止
      continue
    }
    tuple = tuple * 85 + (ch - 33)
    count++
    if (count === 5) {
      if (outPos < expectedBytes) out[outPos++] = (tuple >>> 24) & 0xff
      if (outPos < expectedBytes) out[outPos++] = (tuple >>> 16) & 0xff
      if (outPos < expectedBytes) out[outPos++] = (tuple >>> 8) & 0xff
      if (outPos < expectedBytes) out[outPos++] = tuple & 0xff
      tuple = 0
      count = 0
    }
  }

  if (count > 1 && outPos < expectedBytes) {
    for (let k = count; k < 5; k++) {
      tuple = tuple * 85 + 84
    }
    const remaining = count - 1
    if (remaining >= 1 && outPos < expectedBytes) out[outPos++] = (tuple >>> 24) & 0xff
    if (remaining >= 2 && outPos < expectedBytes) out[outPos++] = (tuple >>> 16) & 0xff
    if (remaining >= 3 && outPos < expectedBytes) out[outPos++] = (tuple >>> 8) & 0xff
  }

  return outPos === expectedBytes ? out : out.subarray(0, outPos)
}

function decodeAsciiHex(bytes: Uint8Array, startOffset: number, expectedBytes: number): Uint8Array {
  const out = new Uint8Array(expectedBytes)
  let outPos = 0
  let high = -1

  for (let i = startOffset; i < bytes.length && outPos < expectedBytes; i++) {
    const ch = bytes[i]
    let nib = -1
    if (ch >= 0x30 && ch <= 0x39) nib = ch - 0x30
    else if (ch >= 0x41 && ch <= 0x46) nib = ch - 0x41 + 10
    else if (ch >= 0x61 && ch <= 0x66) nib = ch - 0x61 + 10
    else if (ch === 0x3e)
      break // '>'
    else continue

    if (high < 0) {
      high = nib
    } else {
      out[outPos++] = (high << 4) | nib
      high = -1
    }
  }

  return outPos === expectedBytes ? out : out.subarray(0, outPos)
}

function extractXmpThumbnailDataUrl(headerText: string): string | null {
  const m = headerText.match(/<xmpGImg:image>([\s\S]*?)<\/xmpGImg:image>/)
  if (!m) return null
  const clean = m[1].replace(/&#xA;|&#10;|\s+/g, '')
  if (clean.length < 64) return null
  return `data:image/jpeg;base64,${clean}`
}

function decodePhotoshopImageData(
  psBytes: Uint8Array,
  headerText: string
): {
  raster: EpsRasterImage
  colorMode: string
  mode: number
  padChannels: number
  binaryKind: number
} | null {
  // %ImageData: cols rows depth mode padChannels blockSize binary "dataStart"
  const imgMatch = headerText.match(
    /%ImageData:\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+"([^"]+)"/
  )
  if (!imgMatch) return null

  const cols = Number(imgMatch[1])
  const rows = Number(imgMatch[2])
  const depth = Number(imgMatch[3])
  const mode = Number(imgMatch[4]) // 1=Grayscale, 3=RGB, 4=CMYK
  const padChannels = Number(imgMatch[5])
  const blockSize = Number(imgMatch[6])
  const binaryKind = Number(imgMatch[7]) // 1=Hex, 2=Binary, 6/7=ASCII85
  const dataStartToken = imgMatch[8]

  if (
    depth !== 8 ||
    cols <= 0 ||
    rows <= 0 ||
    cols > MAX_DIM ||
    rows > MAX_DIM ||
    cols * rows * 4 > MAX_PIXEL_BYTES
  ) {
    return null
  }

  const baseChannels = mode === 1 ? 1 : mode === 3 ? 3 : mode === 4 ? 4 : 0
  if (baseChannels === 0) return null

  const colorMode = mode === 1 ? 'Grayscale' : mode === 3 ? 'RGB' : 'CMYK'
  const totalChannels = baseChannels + Math.max(0, padChannels)
  const expectedRawBytes = cols * rows * totalChannels

  // 定位 %%BeginBinary 之后的 dataStartToken（如 beginimage）
  const beginBinaryIdx = findAsciiSubarray(psBytes, '%%BeginBinary:', 0)
  const searchFrom = beginBinaryIdx >= 0 ? beginBinaryIdx : 0
  const tokenIdx = findAsciiSubarray(psBytes, dataStartToken, searchFrom)
  if (tokenIdx < 0) return null

  // 跳过 dataStartToken 所在行的换行符
  let dataStart = tokenIdx + dataStartToken.length
  while (
    dataStart < psBytes.length &&
    (psBytes[dataStart] === 0x20 ||
      psBytes[dataStart] === 0x09 ||
      psBytes[dataStart] === 0x0d ||
      psBytes[dataStart] === 0x0a)
  ) {
    dataStart++
  }

  let raw: Uint8Array
  if (binaryKind === 6 || binaryKind === 7) {
    raw = decodeAscii85(psBytes, dataStart, expectedRawBytes)
  } else if (binaryKind === 1) {
    raw = decodeAsciiHex(psBytes, dataStart, expectedRawBytes)
  } else if (binaryKind === 2) {
    raw = psBytes.subarray(dataStart, Math.min(psBytes.length, dataStart + expectedRawBytes))
  } else {
    return null
  }

  if (raw.byteLength < cols * rows * baseChannels) {
    return null
  }

  const rgba = new Uint8ClampedArray(cols * rows * 4)
  const isRowPlanar = blockSize === cols || totalChannels > baseChannels

  if (baseChannels === 1) {
    const stride = isRowPlanar ? cols * totalChannels : totalChannels
    for (let y = 0; y < rows; y++) {
      const rowBase = y * cols * totalChannels
      for (let x = 0; x < cols; x++) {
        const g = isRowPlanar ? raw[rowBase + x] : raw[y * stride + x * totalChannels]
        const dst = (y * cols + x) * 4
        rgba[dst] = g
        rgba[dst + 1] = g
        rgba[dst + 2] = g
        rgba[dst + 3] = 255
      }
    }
  } else if (baseChannels === 3) {
    for (let y = 0; y < rows; y++) {
      const rowBase = y * cols * totalChannels
      for (let x = 0; x < cols; x++) {
        let r: number
        let g: number
        let b: number
        if (isRowPlanar) {
          r = raw[rowBase + x]
          g = raw[rowBase + cols + x]
          b = raw[rowBase + cols * 2 + x]
        } else {
          const src = rowBase + x * totalChannels
          r = raw[src]
          g = raw[src + 1]
          b = raw[src + 2]
        }
        const dst = (y * cols + x) * 4
        rgba[dst] = r
        rgba[dst + 1] = g
        rgba[dst + 2] = b
        rgba[dst + 3] = 255
      }
    }
  } else {
    // CMYK -> RGB
    for (let y = 0; y < rows; y++) {
      const rowBase = y * cols * totalChannels
      for (let x = 0; x < cols; x++) {
        let c: number
        let m: number
        let yVal: number
        let k: number
        if (isRowPlanar) {
          c = raw[rowBase + x] / 255
          m = raw[rowBase + cols + x] / 255
          yVal = raw[rowBase + cols * 2 + x] / 255
          k = raw[rowBase + cols * 3 + x] / 255
        } else {
          const src = rowBase + x * totalChannels
          c = raw[src] / 255
          m = raw[src + 1] / 255
          yVal = raw[src + 2] / 255
          k = raw[src + 3] / 255
        }
        const dst = (y * cols + x) * 4
        rgba[dst] = Math.round(255 * (1 - c) * (1 - k))
        rgba[dst + 1] = Math.round(255 * (1 - m) * (1 - k))
        rgba[dst + 2] = Math.round(255 * (1 - yVal) * (1 - k))
        rgba[dst + 3] = 255
      }
    }
  }

  return {
    raster: { width: cols, height: rows, rgba },
    colorMode,
    mode,
    padChannels,
    binaryKind
  }
}

/**
 * 解析 Photoshop EPS 尾部 `gsave % Clipping gsave` ... `clip` ... `beginimage` 矢量形状/文字图层。
 * 路径坐标在 PostScript 归一化 [0..1] 坐标系（Y 轴向上），转换为画布像素坐标（Y 轴向下）。
 */
function extractPhotoshopVectorLayers(
  psBytes: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  mode: number,
  padChannels: number,
  binaryKind: number
): EpsVectorLayer[] {
  const firstEndBin = findAsciiSubarray(psBytes, '%%EndBinary', 0)
  const scanStart = firstEndBin >= 0 ? firstEndBin : 0
  const marker = 'gsave % Clipping gsave'
  if (findAsciiSubarray(psBytes, marker, scanStart) < 0) {
    return []
  }

  const tailText = decodeLatin1(psBytes, scanStart, psBytes.length)
  const blocks = tailText.split(marker).slice(1)
  const layers: EpsVectorLayer[] = []
  const baseChannels = mode === 1 ? 1 : mode === 4 ? 4 : 3
  const totalChannels = baseChannels + Math.max(0, padChannels)

  for (const blk of blocks) {
    const newpathIdx = blk.indexOf('newpath')
    const clipIdx = blk.indexOf('clip')
    if (newpathIdx < 0 || clipIdx <= newpathIdx) continue

    const pathBlock = blk.slice(newpathIdx + 7, clipIdx)
    const cmds: string[] = []
    let curX = 0
    let curY = 0
    const lines = pathBlock.split(/[\r\n]+/)
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line || line.startsWith('%')) continue
      if (line === 'closepath') {
        cmds.push('Z')
        continue
      }
      const parts = line.split(/\s+/)
      const op = parts[parts.length - 1]
      if (op === 'm' && parts.length >= 3) {
        const x = Number(parts[0]) * canvasWidth
        const y = (1 - Number(parts[1])) * canvasHeight
        if (Number.isFinite(x) && Number.isFinite(y)) {
          curX = x
          curY = y
          cmds.push(`M${x.toFixed(2)} ${y.toFixed(2)}`)
        }
      } else if (op === 'l' && parts.length >= 3) {
        const x = Number(parts[0]) * canvasWidth
        const y = (1 - Number(parts[1])) * canvasHeight
        if (Number.isFinite(x) && Number.isFinite(y)) {
          curX = x
          curY = y
          cmds.push(`L${x.toFixed(2)} ${y.toFixed(2)}`)
        }
      } else if (op === 'c' && parts.length >= 7) {
        const x1 = Number(parts[0]) * canvasWidth
        const y1 = (1 - Number(parts[1])) * canvasHeight
        const x2 = Number(parts[2]) * canvasWidth
        const y2 = (1 - Number(parts[3])) * canvasHeight
        const x3 = Number(parts[4]) * canvasWidth
        const y3 = (1 - Number(parts[5])) * canvasHeight
        if ([x1, y1, x2, y2, x3, y3].every(Number.isFinite)) {
          curX = x3
          curY = y3
          cmds.push(
            `C${x1.toFixed(2)} ${y1.toFixed(2)} ${x2.toFixed(2)} ${y2.toFixed(2)} ${x3.toFixed(2)} ${y3.toFixed(2)}`
          )
        }
      } else if (op === 'v' && parts.length >= 5) {
        const x2 = Number(parts[0]) * canvasWidth
        const y2 = (1 - Number(parts[1])) * canvasHeight
        const x3 = Number(parts[2]) * canvasWidth
        const y3 = (1 - Number(parts[3])) * canvasHeight
        if ([x2, y2, x3, y3].every(Number.isFinite)) {
          cmds.push(
            `C${curX.toFixed(2)} ${curY.toFixed(2)} ${x2.toFixed(2)} ${y2.toFixed(2)} ${x3.toFixed(2)} ${y3.toFixed(2)}`
          )
          curX = x3
          curY = y3
        }
      } else if (op === 'y' && parts.length >= 5) {
        const x1 = Number(parts[0]) * canvasWidth
        const y1 = (1 - Number(parts[1])) * canvasHeight
        const x3 = Number(parts[2]) * canvasWidth
        const y3 = (1 - Number(parts[3])) * canvasHeight
        if ([x1, y1, x3, y3].every(Number.isFinite)) {
          cmds.push(
            `C${x1.toFixed(2)} ${y1.toFixed(2)} ${x3.toFixed(2)} ${y3.toFixed(2)} ${x3.toFixed(2)} ${y3.toFixed(2)}`
          )
          curX = x3
          curY = y3
        }
      }
    }

    if (cmds.length === 0) continue

    // 从该图层的 beginimage 子图像流首行采样填充颜色
    let fillCss = 'rgb(0, 0, 0)'
    const biIdx = blk.indexOf('beginimage', clipIdx)
    if (biIdx >= 0) {
      const subColsMatch = blk.slice(clipIdx, biIdx).match(/\/_picsubstr\s+(\d+)\s+string/)
      const subCols = subColsMatch ? Math.max(1, Number(subColsMatch[1])) : 1
      const sampleRowBytes = Math.min(65536, subCols * totalChannels)
      let streamStart = biIdx + 'beginimage'.length
      while (
        streamStart < blk.length &&
        (blk.charCodeAt(streamStart) === 0x20 ||
          blk.charCodeAt(streamStart) === 0x09 ||
          blk.charCodeAt(streamStart) === 0x0d ||
          blk.charCodeAt(streamStart) === 0x0a)
      ) {
        streamStart++
      }
      const streamSliceEnd = Math.min(blk.length, streamStart + sampleRowBytes * 2 + 256)
      const streamBytes = new Uint8Array(streamSliceEnd - streamStart)
      for (let i = 0; i < streamBytes.length; i++) {
        streamBytes[i] = blk.charCodeAt(streamStart + i) & 0xff
      }
      const sample =
        binaryKind === 6 || binaryKind === 7
          ? decodeAscii85(streamBytes, 0, sampleRowBytes)
          : binaryKind === 1
            ? decodeAsciiHex(streamBytes, 0, sampleRowBytes)
            : streamBytes.subarray(0, sampleRowBytes)

      if (sample.length >= baseChannels) {
        if (baseChannels === 1) {
          const g = sample[0]
          fillCss = `rgb(${g}, ${g}, ${g})`
        } else if (baseChannels === 3) {
          const r = sample[0]
          const g = sample.length > subCols ? sample[subCols] : sample[1]
          const b = sample.length > subCols * 2 ? sample[subCols * 2] : sample[2]
          fillCss = `rgb(${r}, ${g}, ${b})`
        } else {
          const c = sample[0] / 255
          const m = (sample.length > subCols ? sample[subCols] : sample[1]) / 255
          const yv = (sample.length > subCols * 2 ? sample[subCols * 2] : sample[2]) / 255
          const k = (sample.length > subCols * 3 ? sample[subCols * 3] : sample[3]) / 255
          const r = Math.round(255 * (1 - c) * (1 - k))
          const g = Math.round(255 * (1 - m) * (1 - k))
          const b = Math.round(255 * (1 - yv) * (1 - k))
          fillCss = `rgb(${r}, ${g}, ${b})`
        }
      }
    }

    layers.push({
      pathData: cmds.join(' '),
      fillCss
    })
  }

  return layers
}

export function parseEpsBuffer(rawBytes: Uint8Array): EpsParseResult {
  // 检查 DOS EPS 二进制封装头 (C5 D0 D3 C6)
  let psBytes = rawBytes
  if (
    rawBytes.length >= 30 &&
    rawBytes[0] === 0xc5 &&
    rawBytes[1] === 0xd0 &&
    rawBytes[2] === 0xd3 &&
    rawBytes[3] === 0xc6
  ) {
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
    const psStart = view.getUint32(4, true)
    const psLen = view.getUint32(8, true)
    if (psStart < rawBytes.length && psLen > 0) {
      psBytes = rawBytes.subarray(psStart, Math.min(rawBytes.length, psStart + psLen))
    }
  }

  // 读取头部与可能存在的 XMP（前 256 KB 足够覆盖 DSC 头部与 XMP）
  const headerScanLen = Math.min(psBytes.length, 256 * 1024)
  const headerText = decodeLatin1(psBytes, 0, headerScanLen)

  const creator = headerText.match(/^%%Creator:\s*(.+)$/m)?.[1]?.trim()
  const title = headerText.match(/^%%Title:\s*(.+)$/m)?.[1]?.trim()
  const creationDate = headerText.match(/^%%CreationDate:\s*(.+)$/m)?.[1]?.trim()

  let boundingBox: [number, number, number, number] | undefined
  const bbMatch = headerText.match(
    /^%%(?:HiRes)?BoundingBox:\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/m
  )
  if (bbMatch) {
    const nums = [Number(bbMatch[1]), Number(bbMatch[2]), Number(bbMatch[3]), Number(bbMatch[4])]
    if (nums.every(Number.isFinite)) {
      boundingBox = [nums[0], nums[1], nums[2], nums[3]]
    }
  }

  const decoded = decodePhotoshopImageData(psBytes, headerText)
  const canvasW =
    decoded?.raster.width ??
    (boundingBox ? Math.max(1, Math.round(boundingBox[2] - boundingBox[0])) : 500)
  const canvasH =
    decoded?.raster.height ??
    (boundingBox ? Math.max(1, Math.round(boundingBox[3] - boundingBox[1])) : 500)
  const vectorLayers = extractPhotoshopVectorLayers(
    psBytes,
    canvasW,
    canvasH,
    decoded?.mode ?? 3,
    decoded?.padChannels ?? 1,
    decoded?.binaryKind ?? 7
  )
  const xmpThumbnailDataUrl =
    decoded || vectorLayers.length > 0 ? null : extractXmpThumbnailDataUrl(headerText)

  return {
    creator,
    title,
    creationDate,
    boundingBox,
    fileSize: rawBytes.byteLength,
    colorMode: decoded?.colorMode,
    raster: decoded?.raster ?? null,
    vectorLayers,
    xmpThumbnailDataUrl
  }
}
