/**
 * 纯 TS 虚拟化 Masonry 瀑布流布局与裁剪引擎（开源侧直通存根，与 `@pro/perf/virtual-masonry-engine` 保持 100% 一致）
 */

export const DEFAULT_MASONRY_GAP = 16
export const DEFAULT_MASONRY_PADDING = 16
export const DEFAULT_MASONRY_OVERSCAN = 320
export const DEFAULT_MASONRY_CALIBRATION_THRESHOLD = 0.15

export interface MasonryLayoutItem {
  index: number
  key: string
  col: number
  left: number
  top: number
  width: number
  height: number
  bottom: number
}

export interface VirtualMasonryLayout {
  columnCount: number
  columnWidth: number
  gap: number
  paddingTop: number
  offsetLeft: number
  totalWidth: number
  totalHeight: number
  columns: MasonryLayoutItem[][]
  itemsByIndex: MasonryLayoutItem[]
  colHeights: number[]
}

export interface BuildVirtualMasonryParams {
  items: readonly any[]
  containerWidth: number
  columnCount: number
  columnWidth: number
  gap?: number
  padding?: number
  gridShowFullFileName?: boolean
  measuredHeights?: ReadonlyMap<string, number>
}

export interface MasonryRect {
  x1: number
  y1: number
  x2: number
  y2: number
}

const MIN_ASPECT_RATIO = 0.35
const MAX_ASPECT_RATIO = 3.0

export function extractItemAspectRatio(item: any): number | null {
  if (!item || typeof item !== 'object') return null

  let w = 0
  let h = 0

  if (typeof item.width === 'number' && typeof item.height === 'number') {
    w = item.width
    h = item.height
  } else if (typeof item.imageWidth === 'number' && typeof item.imageHeight === 'number') {
    w = item.imageWidth
    h = item.imageHeight
  } else if (
    item.dimensions &&
    typeof item.dimensions.width === 'number' &&
    typeof item.dimensions.height === 'number'
  ) {
    w = item.dimensions.width
    h = item.dimensions.height
  } else if (
    item.metadata &&
    typeof item.metadata.width === 'number' &&
    typeof item.metadata.height === 'number'
  ) {
    w = item.metadata.width
    h = item.metadata.height
  } else if (typeof item.aspectRatio === 'number' && Number.isFinite(item.aspectRatio)) {
    if (item.aspectRatio > 0) {
      return Math.min(MAX_ASPECT_RATIO, Math.max(MIN_ASPECT_RATIO, item.aspectRatio))
    }
  }

  if (w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h)) {
    const ratio = w / h
    return Math.min(MAX_ASPECT_RATIO, Math.max(MIN_ASPECT_RATIO, ratio))
  }

  return null
}

export function getMasonryCardChromeHeight(gridShowFullFileName = false): number {
  return gridShowFullFileName ? 84 : 56
}

export function estimateMasonryCardHeight(
  item: any,
  columnWidth: number,
  gridShowFullFileName = false
): number {
  const safeColWidth = Math.max(60, columnWidth)
  const innerWidth = Math.max(44, safeColWidth - 16)
  const chromeHeight = getMasonryCardChromeHeight(gridShowFullFileName)
  const ratio = extractItemAspectRatio(item)
  const rawImageHeight = ratio ? innerWidth / ratio : innerWidth
  const clampedImageHeight = Math.max(100, Math.min(innerWidth * 2.85, rawImageHeight))
  return Math.round(clampedImageHeight + chromeHeight)
}

export function computeCalibratedCardHeight(
  naturalWidth: number,
  naturalHeight: number,
  columnWidth: number,
  gridShowFullFileName = false
): number {
  const safeColWidth = Math.max(60, columnWidth)
  const innerWidth = Math.max(44, safeColWidth - 16)
  const chromeHeight = getMasonryCardChromeHeight(gridShowFullFileName)
  const ratio = Math.min(
    MAX_ASPECT_RATIO,
    Math.max(MIN_ASPECT_RATIO, naturalWidth / Math.max(1, naturalHeight))
  )
  const imageHeight = Math.max(100, Math.min(innerWidth * 2.85, innerWidth / ratio))
  return Math.round(imageHeight + chromeHeight)
}

export function getMasonryItemKey(item: any, index: number): string {
  return (item && typeof item.path === 'string' && item.path) || `masonry-item-${index}`
}

export function buildVirtualMasonryLayout(params: BuildVirtualMasonryParams): VirtualMasonryLayout {
  const {
    items,
    containerWidth,
    columnCount: rawColCount,
    columnWidth: rawColWidth,
    gap = DEFAULT_MASONRY_GAP,
    padding = DEFAULT_MASONRY_PADDING,
    gridShowFullFileName = false,
    measuredHeights
  } = params

  const columnCount = Math.max(1, Math.floor(rawColCount))
  const columnWidth = Math.max(60, Math.round(rawColWidth))
  const totalWidth = columnCount * columnWidth + (columnCount - 1) * gap
  const offsetLeft = Math.max(
    padding,
    Math.floor((Math.max(containerWidth, totalWidth) - totalWidth) / 2)
  )

  const columns: MasonryLayoutItem[][] = Array.from({ length: columnCount }, () => [])
  const colHeights: number[] = new Array(columnCount).fill(0)
  const itemsByIndex: MasonryLayoutItem[] = new Array(items.length)

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const key = getMasonryItemKey(item, i)

    let targetCol = 0
    let minHeight = colHeights[0]
    for (let c = 1; c < columnCount; c++) {
      if (colHeights[c] < minHeight) {
        minHeight = colHeights[c]
        targetCol = c
      }
    }

    const measured = measuredHeights?.get(key)
    const height =
      typeof measured === 'number' && measured > 0
        ? Math.round(measured)
        : estimateMasonryCardHeight(item, columnWidth, gridShowFullFileName)

    const top = colHeights[targetCol]
    const left = targetCol * (columnWidth + gap)
    const entry: MasonryLayoutItem = {
      index: i,
      key,
      col: targetCol,
      left,
      top,
      width: columnWidth,
      height,
      bottom: top + height
    }

    columns[targetCol].push(entry)
    itemsByIndex[i] = entry
    colHeights[targetCol] = top + height + gap
  }

  let totalHeight = 0
  for (let c = 0; c < columnCount; c++) {
    const h = colHeights[c] > 0 ? colHeights[c] - gap : 0
    if (h > totalHeight) totalHeight = h
  }

  return {
    columnCount,
    columnWidth,
    gap,
    paddingTop: padding,
    offsetLeft,
    totalWidth,
    totalHeight,
    columns,
    itemsByIndex,
    colHeights
  }
}

export function calibrateMasonryItemHeight(
  layout: VirtualMasonryLayout,
  index: number,
  naturalWidth: number,
  naturalHeight: number,
  gridShowFullFileName = false,
  threshold = DEFAULT_MASONRY_CALIBRATION_THRESHOLD
): { layout: VirtualMasonryLayout; calibratedHeight: number } | null {
  if (naturalWidth <= 0 || naturalHeight <= 0) return null
  const current = layout.itemsByIndex[index]
  if (!current) return null

  const calibratedHeight = computeCalibratedCardHeight(
    naturalWidth,
    naturalHeight,
    layout.columnWidth,
    gridShowFullFileName
  )
  const relativeDiff = Math.abs(calibratedHeight - current.height) / Math.max(1, current.height)
  if (relativeDiff <= threshold) {
    return null
  }

  const delta = calibratedHeight - current.height
  const colIndex = current.col
  const prevColumn = layout.columns[colIndex]
  const nextColumn = new Array<MasonryLayoutItem>(prevColumn.length)
  const nextItemsByIndex = layout.itemsByIndex.slice()

  let found = false
  for (let i = 0; i < prevColumn.length; i++) {
    const node = prevColumn[i]
    if (!found) {
      if (node.index === index) {
        found = true
        const updated: MasonryLayoutItem = {
          ...node,
          height: calibratedHeight,
          bottom: node.top + calibratedHeight
        }
        nextColumn[i] = updated
        nextItemsByIndex[node.index] = updated
      } else {
        nextColumn[i] = node
      }
    } else {
      const shifted: MasonryLayoutItem = {
        ...node,
        top: node.top + delta,
        bottom: node.bottom + delta
      }
      nextColumn[i] = shifted
      nextItemsByIndex[node.index] = shifted
    }
  }

  if (!found) return null

  const nextColumns = layout.columns.slice()
  nextColumns[colIndex] = nextColumn

  const nextColHeights = layout.colHeights.slice()
  nextColHeights[colIndex] = Math.max(0, nextColHeights[colIndex] + delta)

  let nextTotalHeight = 0
  for (let c = 0; c < nextColHeights.length; c++) {
    const h = nextColHeights[c] > 0 ? nextColHeights[c] - layout.gap : 0
    if (h > nextTotalHeight) nextTotalHeight = h
  }

  return {
    calibratedHeight,
    layout: {
      ...layout,
      columns: nextColumns,
      itemsByIndex: nextItemsByIndex,
      colHeights: nextColHeights,
      totalHeight: nextTotalHeight
    }
  }
}

function findFirstIndexWithBottomGte(
  column: readonly MasonryLayoutItem[],
  targetY: number
): number {
  let lo = 0
  let hi = column.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (column[mid].bottom < targetY) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

export function queryVisibleMasonryItems(
  layout: VirtualMasonryLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan = DEFAULT_MASONRY_OVERSCAN
): MasonryLayoutItem[] {
  const safeViewport = Math.max(0, viewportHeight)
  const safeOverscan = Math.max(0, overscan)
  const windowTop = Math.max(0, scrollTop - layout.paddingTop - safeOverscan)
  const windowBottom = Math.max(0, scrollTop - layout.paddingTop + safeViewport + safeOverscan)

  const visible: MasonryLayoutItem[] = []
  for (let c = 0; c < layout.columns.length; c++) {
    const column = layout.columns[c]
    if (column.length === 0) continue

    const start = findFirstIndexWithBottomGte(column, windowTop)
    for (let i = start; i < column.length; i++) {
      const entry = column[i]
      if (entry.top > windowBottom) break
      visible.push(entry)
    }
  }

  return visible
}

export function queryMasonryItemsInRect(layout: VirtualMasonryLayout, rect: MasonryRect): number[] {
  const stageX1 = Math.min(rect.x1, rect.x2) - layout.offsetLeft
  const stageX2 = Math.max(rect.x1, rect.x2) - layout.offsetLeft
  const stageY1 = Math.min(rect.y1, rect.y2) - layout.paddingTop
  const stageY2 = Math.max(rect.y1, rect.y2) - layout.paddingTop

  const matched: number[] = []

  for (let c = 0; c < layout.columns.length; c++) {
    const column = layout.columns[c]
    if (column.length === 0) continue

    const colLeft = c * (layout.columnWidth + layout.gap)
    const colRight = colLeft + layout.columnWidth
    if (stageX2 <= colLeft || stageX1 >= colRight) continue

    const start = findFirstIndexWithBottomGte(column, stageY1)
    for (let i = start; i < column.length; i++) {
      const entry = column[i]
      if (entry.top >= stageY2) break
      if (
        stageX2 > entry.left &&
        stageX1 < entry.left + entry.width &&
        stageY2 > entry.top &&
        stageY1 < entry.bottom
      ) {
        matched.push(entry.index)
      }
    }
  }

  return matched
}
