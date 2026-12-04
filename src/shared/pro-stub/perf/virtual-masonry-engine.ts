/**
 * 虚拟化 Masonry 瀑布流引擎最小降级存根（开源构建兜底，真实实现位于 `apps/desktop/pro/src/perf/virtual-masonry-engine.ts`）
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

export const extractItemAspectRatio = (_item: any): number | null => null
export const getMasonryCardChromeHeight = (gridShowFullFileName = false): number =>
  gridShowFullFileName ? 84 : 56
export const estimateMasonryCardHeight = (
  _item: any,
  columnWidth: number,
  _gridShowFullFileName = false
): number => Math.max(120, Math.round(columnWidth + 56))
export const computeCalibratedCardHeight = (
  _naturalWidth: number,
  _naturalHeight: number,
  columnWidth: number,
  _gridShowFullFileName = false
): number => Math.max(120, Math.round(columnWidth + 56))
export const getMasonryItemKey = (item: any, index: number): string =>
  (item && typeof item.path === 'string' && item.path) || `masonry-item-${index}`

export function buildVirtualMasonryLayout(params: BuildVirtualMasonryParams): VirtualMasonryLayout {
  const columnCount = Math.max(1, Math.floor(params.columnCount))
  const columnWidth = Math.max(60, Math.round(params.columnWidth))
  const gap = params.gap ?? DEFAULT_MASONRY_GAP
  const paddingTop = params.padding ?? DEFAULT_MASONRY_PADDING
  const totalWidth = columnCount * columnWidth + (columnCount - 1) * gap
  const offsetLeft = Math.max(
    paddingTop,
    Math.floor((Math.max(params.containerWidth, totalWidth) - totalWidth) / 2)
  )
  const itemHeight = columnWidth + 56
  const columns: MasonryLayoutItem[][] = Array.from({ length: columnCount }, () => [])
  const colHeights = new Array<number>(columnCount).fill(0)
  const itemsByIndex: MasonryLayoutItem[] = params.items.map((item, index) => {
    const col = index % columnCount
    const top = colHeights[col]
    const entry: MasonryLayoutItem = {
      index,
      key: getMasonryItemKey(item, index),
      col,
      left: col * (columnWidth + gap),
      top,
      width: columnWidth,
      height: itemHeight,
      bottom: top + itemHeight
    }
    columns[col].push(entry)
    colHeights[col] = top + itemHeight + gap
    return entry
  })
  const totalHeight = Math.max(0, ...colHeights.map(h => (h > 0 ? h - gap : 0)))
  return {
    columnCount,
    columnWidth,
    gap,
    paddingTop,
    offsetLeft,
    totalWidth,
    totalHeight,
    columns,
    itemsByIndex,
    colHeights
  }
}

export interface MasonryHeightMeasurement {
  index: number
  height: number
}

export const calibrateMasonryItemHeight = (
  _layout: VirtualMasonryLayout,
  _index: number,
  _naturalWidth: number,
  _naturalHeight: number,
  _gridShowFullFileName = false,
  _threshold = DEFAULT_MASONRY_CALIBRATION_THRESHOLD
): {
  layout: VirtualMasonryLayout
  calibratedHeight: number
} | null => null

export const calibrateMasonryExactHeights = (
  _layout: VirtualMasonryLayout,
  _measurements: readonly MasonryHeightMeasurement[],
  _minDeltaPx = 1
): {
  layout: VirtualMasonryLayout
  applied: MasonryHeightMeasurement[]
} | null => null

export const queryVisibleMasonryItems = (
  layout: VirtualMasonryLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan = DEFAULT_MASONRY_OVERSCAN
): MasonryLayoutItem[] => {
  const top = Math.max(0, scrollTop - layout.paddingTop - overscan)
  const bottom = Math.max(0, scrollTop - layout.paddingTop + viewportHeight + overscan)
  return layout.itemsByIndex.filter(it => it.bottom >= top && it.top <= bottom)
}

export const queryMasonryItemsInRect = (
  _layout: VirtualMasonryLayout,
  _rect: MasonryRect
): number[] => []
