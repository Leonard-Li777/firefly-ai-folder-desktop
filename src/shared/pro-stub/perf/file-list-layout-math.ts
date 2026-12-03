/**
 * FileList 统一几何布局真源 —— 开源侧直通存根（`@pro/perf/file-list-layout-math`）
 *
 * 与 `pro/src/perf/file-list-layout-math.ts` 保持完全一致的导出符号与签名。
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

export function computeListRowHeight(gridCardWidth = 200): number {
  return Math.max(30, Math.round(32 + ((gridCardWidth - 50) / 350) * 48))
}

export function computeListFontSize(gridCardWidth = 200): number {
  return Math.max(11, Math.min(18, Math.round(11 + ((gridCardWidth - 50) / 350) * 7)))
}

export function computeSearchListRowHeight(
  gridCardWidth?: number,
  defaultHeight = DEFAULT_SEARCH_LIST_ROW_HEIGHT
): number {
  return Math.round(Math.max(88, Math.min(220, gridCardWidth || defaultHeight)))
}

export function computeSearchListWidth(containerWidth: number): number {
  return containerWidth > 6 ? containerWidth - 6 : containerWidth
}

export function computeGridLayout(
  containerWidth: number,
  gridCardWidth = 200,
  gridShowFullFileName = false,
  minColumnWidth = DEFAULT_GRID_MIN_COLUMN_WIDTH
): GridLayoutMetrics {
  const effectiveWidth = gridCardWidth || minColumnWidth || DEFAULT_GRID_MIN_COLUMN_WIDTH
  const gridWidth = Math.max(0, containerWidth - 24)
  const availableWidth = Math.max(0, containerWidth - 48)
  const columnCount = Math.max(1, Math.floor(availableWidth / effectiveWidth))
  const columnWidth = containerWidth > 0 ? gridWidth / columnCount : effectiveWidth
  const cardWidth = Math.min(effectiveWidth, columnWidth)
  const extraTextPadding = gridShowFullFileName ? 90 : 50
  const rowGap = Math.max(4, Math.round(cardWidth * 0.05))
  const rowHeight = Math.max(50, Math.round(cardWidth + extraTextPadding + rowGap))

  return {
    gridWidth,
    availableWidth,
    columnCount,
    columnWidth,
    cardWidth,
    rowGap,
    rowHeight
  }
}

export function computeWaterfallLayout(
  containerWidth: number,
  gridCardWidth = 160
): WaterfallLayoutMetrics {
  const gap = 16
  const padding = 32
  const availableWidth = Math.max(0, containerWidth - padding)
  const effectiveWidth = Math.max(60, gridCardWidth || 160)
  const columnCount = Math.max(1, Math.floor((availableWidth + gap) / (effectiveWidth + gap)))
  const calcColumnWidth = Math.max(
    0,
    Math.min(effectiveWidth, availableWidth - (columnCount - 1) * gap)
  )

  return {
    columnCount,
    calcColumnWidth,
    gap,
    padding
  }
}
