/**
 * Spine Texture Atlas (.atlas) 解析器
 * 兼容 Spine 4.x (`bounds: x, y, w, h`, `rotate: 90`) 与 Spine 3.x (`xy: x, y`, `size: w, h`, `rotate: true`)
 */

export interface AtlasRegion {
  name: string
  x: number
  y: number
  width: number
  height: number
  rotate: number // 0 | 90 | 180 | 270
}

export interface AtlasPage {
  imageName: string
  width: number
  height: number
  filter?: string
  scale?: number
  regions: AtlasRegion[]
}

export interface AtlasParseResult {
  pages: AtlasPage[]
  totalRegions: number
}

function parseNums(val: string): number[] {
  return val
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => Number.isFinite(n))
}

export function parseSpineAtlas(text: string): AtlasParseResult {
  const lines = text.split(/\r?\n/)
  const pages: AtlasPage[] = []
  let currentPage: AtlasPage | null = null
  let currentRegion: AtlasRegion | null = null

  const flushRegion = () => {
    if (currentPage && currentRegion) {
      currentPage.regions.push(currentRegion)
      currentRegion = null
    }
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      flushRegion()
      currentPage = null
      continue
    }

    const isIndented = rawLine.startsWith(' ') || rawLine.startsWith('\t')
    const colonIdx = trimmed.indexOf(':')

    if (!isIndented && colonIdx < 0) {
      // 可能是新页的图片文件名，或者是当前页下的新 region 名称
      if (!currentPage || /\.(png|jpg|jpeg|webp|ktx2|dds|pvr)$/i.test(trimmed)) {
        flushRegion()
        currentPage = {
          imageName: trimmed,
          width: 0,
          height: 0,
          regions: []
        }
        pages.push(currentPage)
      } else {
        flushRegion()
        currentRegion = {
          name: trimmed,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          rotate: 0
        }
      }
      continue
    }

    if (colonIdx > 0 && currentPage) {
      const key = trimmed.slice(0, colonIdx).trim().toLowerCase()
      const val = trimmed.slice(colonIdx + 1).trim()

      if (!currentRegion) {
        // Page header 属性
        if (key === 'size') {
          const [w, h] = parseNums(val)
          if (w > 0 && h > 0) {
            currentPage.width = w
            currentPage.height = h
          }
        } else if (key === 'filter') {
          currentPage.filter = val
        } else if (key === 'scale') {
          const s = Number(val)
          if (Number.isFinite(s)) currentPage.scale = s
        }
      } else {
        // Region 属性
        if (key === 'bounds') {
          const [x, y, w, h] = parseNums(val)
          if ([x, y, w, h].every(n => Number.isFinite(n))) {
            currentRegion.x = x
            currentRegion.y = y
            currentRegion.width = w
            currentRegion.height = h
          }
        } else if (key === 'xy') {
          const [x, y] = parseNums(val)
          if (Number.isFinite(x) && Number.isFinite(y)) {
            currentRegion.x = x
            currentRegion.y = y
          }
        } else if (key === 'size') {
          const [w, h] = parseNums(val)
          if (Number.isFinite(w) && Number.isFinite(h)) {
            currentRegion.width = w
            currentRegion.height = h
          }
        } else if (key === 'rotate') {
          if (val === 'true') currentRegion.rotate = 90
          else if (val === 'false') currentRegion.rotate = 0
          else {
            const deg = Number(val)
            if (Number.isFinite(deg)) currentRegion.rotate = deg
          }
        }
      }
    }
  }

  flushRegion()

  // 若页面未显式声明 size，根据所有 region 的最大边界推算
  for (const page of pages) {
    if (page.width <= 0 || page.height <= 0) {
      let maxX = 1
      let maxY = 1
      for (const r of page.regions) {
        const rw = r.rotate === 90 || r.rotate === 270 ? r.height : r.width
        const rh = r.rotate === 90 || r.rotate === 270 ? r.width : r.height
        maxX = Math.max(maxX, r.x + rw)
        maxY = Math.max(maxY, r.y + rh)
      }
      page.width = page.width || maxX
      page.height = page.height || maxY
    }
  }

  const totalRegions = pages.reduce((acc, p) => acc + p.regions.length, 0)
  return { pages, totalRegions }
}
