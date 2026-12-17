/**
 * Adobe InDesign (.indd) XMP 元数据与色板/缩略图提取器
 *
 * 当 .indd 保存时未开启「Always Save Preview Images with Documents」选项，
 * 文件内不存在 xmpGImg:image 缩略图；本模块提取 XMP 中的创建工具、修改时间、
 * 变更次数、使用字体与 CMYK/RGB 色板，供预览面板展示工程摘要。
 */

export interface InddColorSwatch {
  name: string
  mode: string
  css: string
  detail: string
}

export interface InddXmpMetadata {
  creatorTool?: string
  createDate?: string
  modifyDate?: string
  docChangeCount?: number
  fonts: string[]
  swatches: InddColorSwatch[]
  thumbnailDataUrl: string | null
  fileSize: number
}

function decodeLatin1Slice(bytes: Uint8Array, start: number, end: number): string {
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

function findAscii(bytes: Uint8Array, needle: string, from = 0): number {
  const len = needle.length
  const first = needle.charCodeAt(0)
  const limit = bytes.length - len
  for (let i = from; i <= limit; i++) {
    if (bytes[i] !== first) continue
    let ok = true
    for (let j = 1; j < len; j++) {
      if (bytes[i + j] !== needle.charCodeAt(j)) {
        ok = false
        break
      }
    }
    if (ok) return i
  }
  return -1
}

function cmykToCss(c: number, m: number, y: number, k: number): string {
  const cn = Math.max(0, Math.min(100, c)) / 100
  const mn = Math.max(0, Math.min(100, m)) / 100
  const yn = Math.max(0, Math.min(100, y)) / 100
  const kn = Math.max(0, Math.min(100, k)) / 100
  const r = Math.round(255 * (1 - cn) * (1 - kn))
  const g = Math.round(255 * (1 - mn) * (1 - kn))
  const b = Math.round(255 * (1 - yn) * (1 - kn))
  return `rgb(${r}, ${g}, ${b})`
}

export function extractInddXmpMetadata(rawBytes: Uint8Array): InddXmpMetadata | null {
  const xmpStart = findAscii(rawBytes, '<x:xmpmeta', 0)
  if (xmpStart < 0) return null
  const xmpEnd = findAscii(rawBytes, '</x:xmpmeta>', xmpStart)
  const endPos =
    xmpEnd > xmpStart
      ? xmpEnd + '</x:xmpmeta>'.length
      : Math.min(rawBytes.length, xmpStart + 512 * 1024)

  const xmp = decodeLatin1Slice(rawBytes, xmpStart, endPos)

  const creatorTool = xmp.match(/<xmp:CreatorTool>([^<]+)<\/xmp:CreatorTool>/)?.[1]?.trim()
  const createDate = xmp.match(/<xmp:CreateDate>([^<]+)<\/xmp:CreateDate>/)?.[1]?.trim()
  const modifyDate = xmp.match(/<xmp:ModifyDate>([^<]+)<\/xmp:ModifyDate>/)?.[1]?.trim()
  const changeCountStr = xmp.match(/<idPriv:DocChangeCount>(\d+)<\/idPriv:DocChangeCount>/)?.[1]
  const docChangeCount = changeCountStr ? Number(changeCountStr) : undefined

  // 可选 XMP 内嵌缩略图
  let thumbnailDataUrl: string | null = null
  const thumbMatch = xmp.match(/<xmpGImg:image>([\s\S]*?)<\/xmpGImg:image>/)
  if (thumbMatch) {
    const clean = thumbMatch[1].replace(/&#xA;|&#10;|\s+/g, '')
    if (clean.length >= 64) {
      thumbnailDataUrl = `data:image/jpeg;base64,${clean}`
    }
  }

  // 提取字体
  const fontSet = new Set<string>()
  const fontRe =
    /<stFnt:fontFamily>([^<]+)<\/stFnt:fontFamily>|<stFnt:fontName>([^<]+)<\/stFnt:fontName>/g
  let fm: RegExpExecArray | null
  while ((fm = fontRe.exec(xmp)) !== null) {
    const name = (fm[1] || fm[2] || '').trim()
    if (name) fontSet.add(name)
  }

  // 提取色板 (xmpTPg:Colorants)
  const swatches: InddColorSwatch[] = []
  const liRe = /<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/g
  let lm: RegExpExecArray | null
  while ((lm = liRe.exec(xmp)) !== null) {
    const block = lm[1]
    const name = block.match(/<xmpG:swatchName>([^<]+)<\/xmpG:swatchName>/)?.[1]?.trim()
    if (!name) continue
    const mode = block.match(/<xmpG:mode>([^<]+)<\/xmpG:mode>/)?.[1]?.trim() || 'CMYK'
    if (mode === 'RGB') {
      const r = Number(block.match(/<xmpG:red>([\d.]+)<\/xmpG:red>/)?.[1] ?? 0)
      const g = Number(block.match(/<xmpG:green>([\d.]+)<\/xmpG:green>/)?.[1] ?? 0)
      const b = Number(block.match(/<xmpG:blue>([\d.]+)<\/xmpG:blue>/)?.[1] ?? 0)
      swatches.push({
        name,
        mode: 'RGB',
        css: `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`,
        detail: `R${Math.round(r)} G${Math.round(g)} B${Math.round(b)}`
      })
    } else {
      const c = Number(block.match(/<xmpG:cyan>([\d.]+)<\/xmpG:cyan>/)?.[1] ?? 0)
      const m = Number(block.match(/<xmpG:magenta>([\d.]+)<\/xmpG:magenta>/)?.[1] ?? 0)
      const y = Number(block.match(/<xmpG:yellow>([\d.]+)<\/xmpG:yellow>/)?.[1] ?? 0)
      const k = Number(block.match(/<xmpG:black>([\d.]+)<\/xmpG:black>/)?.[1] ?? 0)
      swatches.push({
        name,
        mode: 'CMYK',
        css: cmykToCss(c, m, y, k),
        detail: `C${Math.round(c)} M${Math.round(m)} Y${Math.round(y)} K${Math.round(k)}`
      })
    }
    if (swatches.length >= 24) break
  }

  return {
    creatorTool,
    createDate,
    modifyDate,
    docChangeCount,
    fonts: Array.from(fontSet),
    swatches,
    thumbnailDataUrl,
    fileSize: rawBytes.byteLength
  }
}
