/**
 * Adobe InDesign IDML (.idml) 轻量级纯前端解析器
 *
 * IDML 本质为 ZIP 容器（含 designmap.xml、Spreads/*.xml、Stories/*.xml、Resources/Graphic.xml、META-INF/metadata.xml）。
 * 本模块不依赖第三方解压/XML 库，使用标准 DecompressionStream('deflate-raw') 在严格内存预算下
 * 解析页面尺寸、页边距、矢量图形与富文本文本框，供矢量画布直接渲染预览。
 */

export interface IdmlColor {
  css: string
}

export interface IdmlTextRun {
  text: string
  fontFamily?: string
  fontStyle?: string
  pointSize?: number
  fillColor?: string
  fillTint?: number
}

export interface IdmlParagraph {
  justification?: 'left' | 'center' | 'right' | 'justify'
  runs: IdmlTextRun[]
}

export interface IdmlStory {
  id: string
  paragraphs: IdmlParagraph[]
  plainText: string
}

export interface IdmlShapeItem {
  kind: 'rectangle' | 'oval' | 'polygon' | 'line'
  pathData: string
  fillColor: string
  strokeColor: string
  strokeWeight: number
  bounds: { x: number; y: number; width: number; height: number }
}

export interface IdmlTextFrameItem {
  id: string
  storyId: string
  x: number
  y: number
  width: number
  height: number
  fillColor: string
  strokeColor: string
  strokeWeight: number
  story: IdmlStory | null
}

export interface IdmlPage {
  name: string
  widthPt: number
  heightPt: number
  margins: { top: number; bottom: number; left: number; right: number }
  shapes: IdmlShapeItem[]
  textFrames: IdmlTextFrameItem[]
}

export interface IdmlDocument {
  creatorTool?: string
  modifyDate?: string
  fonts: string[]
  pages: IdmlPage[]
  totalTextFrames: number
  totalShapes: number
  plainTextPreview: string
}

const MAX_ZIP_ENTRIES = 512
const MAX_ENTRY_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 32 * 1024 * 1024

// -------------------- 轻量级受限 ZIP 解压器 --------------------

async function inflateRawBounded(input: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream is not available in this runtime')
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
      // ignore if reader canceled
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

async function readZipTextEntries(bytes: Uint8Array): Promise<Map<string, string>> {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('Invalid IDML archive: missing ZIP signature')
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // 反向查找 End of Central Directory (0x06054b50)
  const searchStart = Math.max(0, bytes.length - 65557)
  let eocdOffset = -1
  for (let i = bytes.length - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid IDML archive: missing ZIP central directory')
  }

  const totalEntries = Math.min(view.getUint16(eocdOffset + 10, true), MAX_ZIP_ENTRIES)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  const decoder = new TextDecoder('utf-8')
  const files = new Map<string, string>()

  let pos = cdOffset
  let cumulativeBytes = 0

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
    const needed =
      lower === 'designmap.xml' ||
      lower === 'meta-inf/metadata.xml' ||
      lower === 'resources/graphic.xml' ||
      lower.startsWith('spreads/') ||
      lower.startsWith('stories/')
    if (!needed || !lower.endsWith('.xml')) continue
    if (uncompSize > MAX_ENTRY_BYTES || cumulativeBytes + uncompSize > MAX_TOTAL_BYTES) continue
    if (localHdrOff + 30 > bytes.length || view.getUint32(localHdrOff, true) !== 0x04034b50) {
      continue
    }

    const lNameLen = view.getUint16(localHdrOff + 26, true)
    const lExtraLen = view.getUint16(localHdrOff + 28, true)
    const dataStart = localHdrOff + 30 + lNameLen + lExtraLen
    if (dataStart + compSize > bytes.length) continue

    const rawSlice = bytes.subarray(dataStart, dataStart + compSize)
    let plain: Uint8Array
    if (method === 0) {
      plain = rawSlice
    } else if (method === 8) {
      plain = await inflateRawBounded(rawSlice, MAX_ENTRY_BYTES)
    } else {
      continue
    }
    cumulativeBytes += plain.byteLength
    files.set(name, decoder.decode(plain))
  }

  return files
}

// -------------------- XML 辅助工具 --------------------

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2])
  }
  return attrs
}

function parseNumbers(raw?: string): number[] {
  if (!raw) return []
  return raw
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter(n => Number.isFinite(n))
}

function applyAffine(m: number[], x: number, y: number): [number, number] {
  if (m.length < 6) return [x, y]
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
}

function parseColors(graphicXml?: string): Map<string, string> {
  const colors = new Map<string, string>([
    ['Color/Black', '#111827'],
    ['Color/Paper', '#ffffff'],
    ['Color/Registration', '#111827'],
    ['Swatch/None', 'none'],
    ['n', 'none']
  ])
  if (!graphicXml) return colors

  const re = /<Color\b([^>]*?)\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(graphicXml)) !== null) {
    const attrs = parseAttributes(m[1])
    const self = attrs.Self
    if (!self) continue
    const space = attrs.Space
    const vals = parseNumbers(attrs.ColorValue)
    if (space === 'RGB' && vals.length >= 3) {
      const r = Math.round(Math.max(0, Math.min(255, vals[0])))
      const g = Math.round(Math.max(0, Math.min(255, vals[1])))
      const b = Math.round(Math.max(0, Math.min(255, vals[2])))
      colors.set(self, `rgb(${r}, ${g}, ${b})`)
    } else if (space === 'CMYK' && vals.length >= 4) {
      const c = Math.max(0, Math.min(100, vals[0])) / 100
      const mg = Math.max(0, Math.min(100, vals[1])) / 100
      const y = Math.max(0, Math.min(100, vals[2])) / 100
      const k = Math.max(0, Math.min(100, vals[3])) / 100
      const r = Math.round(255 * (1 - c) * (1 - k))
      const g = Math.round(255 * (1 - mg) * (1 - k))
      const b = Math.round(255 * (1 - y) * (1 - k))
      colors.set(self, `rgb(${r}, ${g}, ${b})`)
    }
  }
  return colors
}

function resolveColorWithTint(
  colorRef: string | undefined,
  tint: number | undefined,
  colors: Map<string, string>,
  fallback: string
): string {
  if (!colorRef || colorRef === 'Swatch/None' || colorRef === 'n') return fallback
  const base = colors.get(colorRef) ?? fallback
  if (base === 'none') return 'none'
  if (typeof tint === 'number' && Number.isFinite(tint) && tint >= 0 && tint < 100) {
    // 将基色与白色按 FillTint 百分比混合（InDesign Tint 语义）
    const ratio = tint / 100
    let r = 17
    let g = 24
    let b = 39
    if (base.startsWith('#') && base.length === 7) {
      r = parseInt(base.slice(1, 3), 16)
      g = parseInt(base.slice(3, 5), 16)
      b = parseInt(base.slice(5, 7), 16)
    } else {
      const match = base.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/)
      if (match) {
        r = Number(match[1])
        g = Number(match[2])
        b = Number(match[3])
      }
    }
    const mr = Math.round(255 - (255 - r) * ratio)
    const mg = Math.round(255 - (255 - g) * ratio)
    const mb = Math.round(255 - (255 - b) * ratio)
    return `rgb(${mr}, ${mg}, ${mb})`
  }
  return base
}

function parseJustification(raw?: string): 'left' | 'center' | 'right' | 'justify' | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower.includes('center')) return 'center'
  if (lower.includes('right')) return 'right'
  if (lower.includes('fullyjustified') || lower.includes('justify')) return 'justify'
  return 'left'
}

function parseStoryXml(
  xml: string,
  colors: Map<string, string>,
  fontSet: Set<string>
): IdmlStory | null {
  const storyMatch = xml.match(/<Story\b([^>]*)>([\s\S]*?)<\/Story>/)
  if (!storyMatch) return null
  const storyAttrs = parseAttributes(storyMatch[1])
  const storyId = storyAttrs.Self
  if (!storyId) return null

  const body = storyMatch[2]
  const paragraphs: IdmlParagraph[] = []
  const plainLines: string[] = []

  const paraRe = /<ParagraphStyleRange\b([^>]*)>([\s\S]*?)<\/ParagraphStyleRange>/g
  let pm: RegExpExecArray | null
  while ((pm = paraRe.exec(body)) !== null) {
    const pAttrs = parseAttributes(pm[1])
    const justification = parseJustification(pAttrs.Justification)
    const pBody = pm[2]

    let currentRuns: IdmlTextRun[] = []
    let currentLineText = ''

    const flushLine = () => {
      paragraphs.push({ justification, runs: currentRuns })
      plainLines.push(currentLineText)
      currentRuns = []
      currentLineText = ''
    }

    const charRe = /<CharacterStyleRange\b([^>]*)>([\s\S]*?)<\/CharacterStyleRange>/g
    let cm: RegExpExecArray | null
    while ((cm = charRe.exec(pBody)) !== null) {
      const cAttrs = parseAttributes(cm[1])
      const cBody = cm[2]

      const fontMatch = cBody.match(/<AppliedFont\b[^>]*>([\s\S]*?)<\/AppliedFont>/)
      const fontFamily = fontMatch ? decodeXmlEntities(fontMatch[1]).trim() : undefined
      if (fontFamily) fontSet.add(fontFamily)

      const pointSize = cAttrs.PointSize ? Number(cAttrs.PointSize) : undefined
      const fillTint = cAttrs.FillTint ? Number(cAttrs.FillTint) : undefined
      const fillColor = resolveColorWithTint(cAttrs.FillColor, fillTint, colors, '#111827')
      const fontStyle = cAttrs.FontStyle

      // 按顺序提取 <Content>...</Content> 与 <Br />
      const tokenRe = /<Content>([\s\S]*?)<\/Content>|<Br\s*\/>/g
      let tm: RegExpExecArray | null
      while ((tm = tokenRe.exec(cBody)) !== null) {
        if (tm[0].startsWith('<Br')) {
          flushLine()
        } else {
          const text = decodeXmlEntities(tm[1])
          if (text.length > 0) {
            currentRuns.push({
              text,
              fontFamily,
              fontStyle,
              pointSize: Number.isFinite(pointSize) ? pointSize : undefined,
              fillColor,
              fillTint: Number.isFinite(fillTint) ? fillTint : undefined
            })
            currentLineText += text
          }
        }
      }
    }

    if (currentRuns.length > 0 || paragraphs.length === 0) {
      flushLine()
    }
  }

  return {
    id: storyId,
    paragraphs,
    plainText: plainLines.join('\n').trim()
  }
}

function extractPathPoints(
  itemBody: string,
  transform: number[]
): { points: Array<[number, number]>; pathOpen: boolean } {
  const pathOpen = /<GeometryPathType\b[^>]*PathOpen="true"/.test(itemBody)
  const points: Array<[number, number]> = []
  const ptRe = /<PathPointType\b([^>]*?)\/>/g
  let m: RegExpExecArray | null
  while ((m = ptRe.exec(itemBody)) !== null) {
    const attrs = parseAttributes(m[1])
    const anchor = parseNumbers(attrs.Anchor)
    if (anchor.length >= 2) {
      points.push(applyAffine(transform, anchor[0], anchor[1]))
    }
  }
  return { points, pathOpen }
}

function computePointsBounds(points: Array<[number, number]>) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const [x, y] of points) {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY)
  }
}

function parseSpreadPages(
  xml: string,
  stories: Map<string, IdmlStory>,
  colors: Map<string, string>
): IdmlPage[] {
  const pages: Array<{
    name: string
    x0: number
    y0: number
    widthPt: number
    heightPt: number
    margins: { top: number; bottom: number; left: number; right: number }
    shapes: IdmlShapeItem[]
    textFrames: IdmlTextFrameItem[]
  }> = []

  // 1. 提取所有 <Page>
  const pageRe = /<Page\b([^>]*)>([\s\S]*?)<\/Page>/g
  let pm: RegExpExecArray | null
  while ((pm = pageRe.exec(xml)) !== null) {
    const attrs = parseAttributes(pm[1])
    const pBody = pm[2]
    const gb = parseNumbers(attrs.GeometricBounds) // [y1, x1, y2, x2]
    const tr = parseNumbers(attrs.ItemTransform)
    if (gb.length < 4) continue
    const [top, left, bottom, right] = gb
    const [x0, y0] = applyAffine(tr, left, top)
    const [x1, y1] = applyAffine(tr, right, bottom)

    const marginMatch = pBody.match(/<MarginPreference\b([^>]*?)\/>/)
    const mAttrs = marginMatch ? parseAttributes(marginMatch[1]) : {}
    const margins = {
      top: Number(mAttrs.Top) || 0,
      bottom: Number(mAttrs.Bottom) || 0,
      left: Number(mAttrs.Left) || 0,
      right: Number(mAttrs.Right) || 0
    }

    pages.push({
      name: attrs.Name || String(pages.length + 1),
      x0: Math.min(x0, x1),
      y0: Math.min(y0, y1),
      widthPt: Math.max(1, Math.abs(x1 - x0)),
      heightPt: Math.max(1, Math.abs(y1 - y0)),
      margins,
      shapes: [],
      textFrames: []
    })
  }

  if (pages.length === 0) return []

  const findHostPage = (cx: number, cy: number) => {
    for (const p of pages) {
      if (
        cx >= p.x0 - 20 &&
        cx <= p.x0 + p.widthPt + 20 &&
        cy >= p.y0 - 20 &&
        cy <= p.y0 + p.heightPt + 20
      ) {
        return p
      }
    }
    return pages[0]
  }

  // 2. 提取所有 <TextFrame>
  const tfRe = /<TextFrame\b([^>]*)>([\s\S]*?)<\/TextFrame>/g
  let tfm: RegExpExecArray | null
  while ((tfm = tfRe.exec(xml)) !== null) {
    const attrs = parseAttributes(tfm[1])
    if (attrs.Visible === 'false') continue
    const tr = parseNumbers(attrs.ItemTransform)
    const { points } = extractPathPoints(tfm[2], tr)
    if (points.length < 2) continue
    const bounds = computePointsBounds(points)
    const host = findHostPage(bounds.x + bounds.width * 0.5, bounds.y + bounds.height * 0.5)
    const storyId = attrs.ParentStory || ''

    host.textFrames.push({
      id: attrs.Self || `tf_${host.textFrames.length}`,
      storyId,
      x: bounds.x - host.x0,
      y: bounds.y - host.y0,
      width: bounds.width,
      height: bounds.height,
      fillColor: resolveColorWithTint(attrs.FillColor, undefined, colors, 'none'),
      strokeColor: resolveColorWithTint(attrs.StrokeColor, undefined, colors, 'none'),
      strokeWeight: Number(attrs.StrokeWeight) || 0,
      story: storyId ? (stories.get(storyId) ?? null) : null
    })
  }

  // 3. 提取矢量图形 (<Rectangle>, <Oval>, <Polygon>, <GraphicLine>)
  const shapeSpecs: Array<{ tag: string; kind: IdmlShapeItem['kind'] }> = [
    { tag: 'Rectangle', kind: 'rectangle' },
    { tag: 'Oval', kind: 'oval' },
    { tag: 'Polygon', kind: 'polygon' },
    { tag: 'GraphicLine', kind: 'line' }
  ]

  for (const spec of shapeSpecs) {
    const sRe = new RegExp(`<${spec.tag}\\b([^>]*)>([\\s\\S]*?)<\\/${spec.tag}>`, 'g')
    let sm: RegExpExecArray | null
    while ((sm = sRe.exec(xml)) !== null) {
      const attrs = parseAttributes(sm[1])
      if (attrs.Visible === 'false') continue
      const tr = parseNumbers(attrs.ItemTransform)
      const { points, pathOpen } = extractPathPoints(sm[2], tr)
      if (points.length < 2) continue
      const bounds = computePointsBounds(points)
      const host = findHostPage(bounds.x + bounds.width * 0.5, bounds.y + bounds.height * 0.5)

      const fillColor = resolveColorWithTint(attrs.FillColor, undefined, colors, 'none')
      const strokeColor = resolveColorWithTint(attrs.StrokeColor, undefined, colors, 'none')
      const strokeWeight = Number(attrs.StrokeWeight) || (strokeColor !== 'none' ? 1 : 0)
      if (fillColor === 'none' && strokeColor === 'none') continue

      const localPts = points.map(([px, py]) => [px - host.x0, py - host.y0] as [number, number])
      const pathCmds = localPts
        .map(([lx, ly], idx) => `${idx === 0 ? 'M' : 'L'}${lx.toFixed(2)} ${ly.toFixed(2)}`)
        .join(' ')
      const pathData = pathOpen || spec.kind === 'line' ? pathCmds : `${pathCmds} Z`

      host.shapes.push({
        kind: spec.kind,
        pathData,
        fillColor,
        strokeColor,
        strokeWeight,
        bounds: {
          x: bounds.x - host.x0,
          y: bounds.y - host.y0,
          width: bounds.width,
          height: bounds.height
        }
      })
    }
  }

  return pages.map(p => ({
    name: p.name,
    widthPt: p.widthPt,
    heightPt: p.heightPt,
    margins: p.margins,
    shapes: p.shapes,
    textFrames: p.textFrames
  }))
}

/**
 * 解析 .idml 二进制缓冲区，返回矢量页面、富文本与文档元信息。
 */
export async function parseIdmlBuffer(rawBytes: Uint8Array): Promise<IdmlDocument> {
  const entries = await readZipTextEntries(rawBytes)
  const metadataXml = entries.get('META-INF/metadata.xml')
  const graphicXml = entries.get('Resources/Graphic.xml')
  const designMapXml = entries.get('designmap.xml')

  const creatorMatch = metadataXml?.match(/<xmp:CreatorTool>([\s\S]*?)<\/xmp:CreatorTool>/)
  const modifyMatch = metadataXml?.match(/<xmp:ModifyDate>([\s\S]*?)<\/xmp:ModifyDate>/)
  const creatorTool = creatorMatch ? decodeXmlEntities(creatorMatch[1]).trim() : undefined
  const modifyDate = modifyMatch ? decodeXmlEntities(modifyMatch[1]).trim() : undefined

  const colors = parseColors(graphicXml)
  const fontSet = new Set<string>()
  const stories = new Map<string, IdmlStory>()

  for (const [name, xml] of entries.entries()) {
    if (name.startsWith('Stories/') && name.endsWith('.xml')) {
      const story = parseStoryXml(xml, colors, fontSet)
      if (story) {
        stories.set(story.id, story)
      }
    }
  }

  // 按 designmap.xml 顺序收集 Spread，缺失时回退按文件名排序
  const orderedSpreads: string[] = []
  if (designMapXml) {
    const refRe = /<idPkg:Spread\b[^>]*src="([^"]+)"/g
    let rm: RegExpExecArray | null
    while ((rm = refRe.exec(designMapXml)) !== null) {
      if (entries.has(rm[1])) {
        orderedSpreads.push(rm[1])
      }
    }
  }
  if (orderedSpreads.length === 0) {
    for (const name of Array.from(entries.keys()).sort()) {
      if (name.startsWith('Spreads/') && name.endsWith('.xml')) {
        orderedSpreads.push(name)
      }
    }
  }

  const pages: IdmlPage[] = []
  for (const spreadPath of orderedSpreads) {
    const spreadXml = entries.get(spreadPath)
    if (!spreadXml) continue
    pages.push(...parseSpreadPages(spreadXml, stories, colors))
  }

  const totalTextFrames = pages.reduce((sum, p) => sum + p.textFrames.length, 0)
  const totalShapes = pages.reduce((sum, p) => sum + p.shapes.length, 0)
  const plainTextPreview = Array.from(stories.values())
    .map(s => s.plainText)
    .filter(Boolean)
    .join('\n\n')

  return {
    creatorTool,
    modifyDate,
    fonts: Array.from(fontSet),
    pages,
    totalTextFrames,
    totalShapes,
    plainTextPreview
  }
}
