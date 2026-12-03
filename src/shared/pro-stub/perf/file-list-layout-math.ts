/**
 * FileList 几何布局最小降级存根（开源构建兜底，真实实现位于 `apps/desktop/pro/src/perf/file-list-layout-math.ts`）
 */

export const DEFAULT_GRID_MIN_COLUMN_WIDTH = 160
export const DEFAULT_SEARCH_LIST_ROW_HEIGHT = 104

export interface GridLayoutMetrics {
  gridWidth: number
  availableWidth: number
  columnCount: number
  columnWidth: number
  cardWidth: number
  rowGap: number
  rowHeight: number
}

export interface WaterfallLayoutMetrics {
  columnCount: number
  calcColumnWidth: number
  gap: number
  padding: number
}

export const computeListRowHeight = (_gridCardWidth = 200): number => 48
export const computeListFontSize = (_gridCardWidth = 200): number => 14
export const computeSearchListRowHeight = (
  _gridCardWidth?: number,
  defaultHeight = DEFAULT_SEARCH_LIST_ROW_HEIGHT
): number => defaultHeight
export const computeSearchListWidth = (containerWidth: number): number =>
  Math.max(0, containerWidth)

export function computeGridLayout(
  containerWidth: number,
  gridCardWidth = 200,
  _gridShowFullFileName = false,
  minColumnWidth = DEFAULT_GRID_MIN_COLUMN_WIDTH
): GridLayoutMetrics {
  const cardWidth = Math.max(minColumnWidth, gridCardWidth || minColumnWidth)
  const columnCount = Math.max(1, Math.floor(Math.max(0, containerWidth) / cardWidth))
  const columnWidth = containerWidth > 0 ? containerWidth / columnCount : cardWidth
  return {
    gridWidth: Math.max(0, containerWidth),
    availableWidth: Math.max(0, containerWidth),
    columnCount,
    columnWidth,
    cardWidth,
    rowGap: 8,
    rowHeight: cardWidth + 58
  }
}

export function computeWaterfallLayout(
  containerWidth: number,
  gridCardWidth = 160
): WaterfallLayoutMetrics {
  const gap = 16
  const padding = 32
  const calcColumnWidth = Math.max(60, gridCardWidth || 160)
  const columnCount = Math.max(
    1,
    Math.floor((Math.max(0, containerWidth - padding) + gap) / (calcColumnWidth + gap))
  )
  return { columnCount, calcColumnWidth, gap, padding }
}
