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

export type RowKind = 'items' | 'group-header'

export interface RowLayout {
  readonly rowCount: number
  readonly layoutVersion: string
  rowKind(rowIndex: number): RowKind
  heightAt(rowIndex: number): number
  offsetAt(rowIndex: number): number
  rowAt(offset: number): number
  itemToRow(itemIndex: number): number
  itemToColumn(itemIndex: number): number
  rowToItem(rowIndex: number, columnIndex?: number): number
}

export interface UniformRowLayoutOptions {
  viewMode: string
  itemCount: number
  containerWidth: number
  rowHeight: number
  columnCount?: number
  columnWidth?: number
  density?: string | number
  groupVersion?: string | number
}

export interface GroupedRowLayoutGroup {
  id: string
  itemCount: number
  collapsed?: boolean
}

export interface GroupedRowLayoutOptions {
  viewMode: string
  groups: GroupedRowLayoutGroup[]
  containerWidth: number
  rowHeight: number
  groupHeaderHeight: number
  columnCount?: number
  columnWidth?: number
  density?: string | number
  groupVersion?: string | number
}

export interface GroupedRowLayout extends RowLayout {
  readonly groupHeaderRows: readonly number[]
  rowToGroupIndex(rowIndex: number): number
}

export function createUniformRowLayout(options: UniformRowLayoutOptions): RowLayout {
  const safeItemCount = Number.isFinite(options.itemCount)
    ? Math.max(0, Math.floor(options.itemCount))
    : 0
  const safeColumnCount = Number.isFinite(options.columnCount)
    ? Math.max(1, Math.floor(options.columnCount as number))
    : 1
  const safeRowHeight = Number.isFinite(options.rowHeight)
    ? Math.max(1, Math.round(options.rowHeight))
    : 1
  const safeContainerWidth = Number.isFinite(options.containerWidth)
    ? Math.round(options.containerWidth)
    : 0
  const safeColumnWidth = Number.isFinite(options.columnWidth)
    ? Math.round(options.columnWidth as number)
    : 0
  const rowCount = safeItemCount === 0 ? 0 : Math.ceil(safeItemCount / safeColumnCount)
  const layoutVersion = [
    options.viewMode,
    safeContainerWidth,
    safeColumnCount,
    safeColumnWidth,
    safeRowHeight,
    options.density ?? 'default',
    options.groupVersion ?? 0
  ].join(':')

  return {
    rowCount,
    layoutVersion,
    rowKind: () => 'items',
    heightAt: () => safeRowHeight,
    offsetAt: (rowIndex: number) =>
      (Number.isFinite(rowIndex) ? Math.max(0, Math.floor(rowIndex)) : 0) * safeRowHeight,
    rowAt: (offset: number) => {
      if (rowCount === 0) return -1
      if (!Number.isFinite(offset) || offset <= 0) return 0
      return Math.min(rowCount - 1, Math.floor(offset / safeRowHeight))
    },
    itemToRow: (itemIndex: number) => {
      if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= safeItemCount) return -1
      return Math.floor(itemIndex / safeColumnCount)
    },
    itemToColumn: (itemIndex: number) => {
      if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= safeItemCount) return -1
      return itemIndex % safeColumnCount
    },
    rowToItem: (rowIndex: number, columnIndex = 0) => {
      if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rowCount) return -1
      if (!Number.isInteger(columnIndex) || columnIndex < 0 || columnIndex >= safeColumnCount) {
        return -1
      }
      const idx = rowIndex * safeColumnCount + columnIndex
      return idx < safeItemCount ? idx : -1
    }
  }
}

export function createGroupedRowLayout(options: GroupedRowLayoutOptions): GroupedRowLayout {
  const safeColumnCount = Number.isFinite(options.columnCount)
    ? Math.max(1, Math.floor(options.columnCount as number))
    : 1
  const safeRowHeight = Number.isFinite(options.rowHeight)
    ? Math.max(1, Math.round(options.rowHeight))
    : 1
  const safeHeaderHeight = Number.isFinite(options.groupHeaderHeight)
    ? Math.max(1, Math.round(options.groupHeaderHeight))
    : 36
  const safeContainerWidth = Number.isFinite(options.containerWidth)
    ? Math.round(options.containerWidth)
    : 0
  const safeColumnWidth = Number.isFinite(options.columnWidth)
    ? Math.round(options.columnWidth as number)
    : 0

  const rowKinds: RowKind[] = []
  const rowHeights: number[] = []
  const rowOffsets: number[] = [0]
  const rowGroupIndex: number[] = []
  const rowItemStart: number[] = []
  const rowItemCount: number[] = []
  const groupHeaderRows: number[] = []
  const itemToRowArr: number[] = []
  const itemToColArr: number[] = []
  const groupSigParts: string[] = []

  let runningOffset = 0
  let globalItemCursor = 0

  for (let gIdx = 0; gIdx < options.groups.length; gIdx++) {
    const group = options.groups[gIdx]
    const count = Number.isFinite(group.itemCount) ? Math.max(0, Math.floor(group.itemCount)) : 0
    if (count === 0) continue
    const collapsed = Boolean(group.collapsed)
    groupSigParts.push(`${group.id}:${count}:${collapsed ? 1 : 0}`)

    const headerRowIndex = rowKinds.length
    groupHeaderRows.push(headerRowIndex)
    rowKinds.push('group-header')
    rowHeights.push(safeHeaderHeight)
    runningOffset += safeHeaderHeight
    rowOffsets.push(runningOffset)
    rowGroupIndex.push(gIdx)
    rowItemStart.push(-1)
    rowItemCount.push(0)

    if (collapsed) {
      for (let i = 0; i < count; i++) {
        itemToRowArr.push(-1)
        itemToColArr.push(-1)
      }
      globalItemCursor += count
      continue
    }

    const groupDataRows = Math.ceil(count / safeColumnCount)
    for (let r = 0; r < groupDataRows; r++) {
      const virtualRowIdx = rowKinds.length
      const startInGroup = r * safeColumnCount
      const inRowCount = Math.min(safeColumnCount, count - startInGroup)
      rowKinds.push('items')
      rowHeights.push(safeRowHeight)
      runningOffset += safeRowHeight
      rowOffsets.push(runningOffset)
      rowGroupIndex.push(gIdx)
      rowItemStart.push(globalItemCursor + startInGroup)
      rowItemCount.push(inRowCount)

      for (let c = 0; c < inRowCount; c++) {
        itemToRowArr.push(virtualRowIdx)
        itemToColArr.push(c)
      }
    }
    globalItemCursor += count
  }

  const rowCount = rowKinds.length
  const totalItemCount = itemToRowArr.length
  const layoutVersion = [
    options.viewMode,
    safeContainerWidth,
    safeColumnCount,
    safeColumnWidth,
    safeRowHeight,
    safeHeaderHeight,
    options.density ?? 'default',
    options.groupVersion ?? 0,
    groupSigParts.join(',')
  ].join(':')

  return {
    rowCount,
    layoutVersion,
    groupHeaderRows,
    rowKind: (rowIndex: number) => {
      if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rowCount) return 'items'
      return rowKinds[rowIndex]
    },
    heightAt: (rowIndex: number) => {
      if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rowCount) return safeRowHeight
      return rowHeights[rowIndex]
    },
    offsetAt: (rowIndex: number) => {
      if (rowCount === 0) return 0
      const clamped = Number.isFinite(rowIndex)
        ? Math.max(0, Math.min(rowCount, Math.floor(rowIndex)))
        : 0
      return rowOffsets[clamped]
    },
    rowAt: (offset: number) => {
      if (rowCount === 0) return -1
      if (!Number.isFinite(offset) || offset <= 0) return 0
      if (offset >= runningOffset) return rowCount - 1
      let lo = 0
      let hi = rowCount - 1
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1
        const start = rowOffsets[mid]
        const end = rowOffsets[mid + 1]
        if (offset < start) {
          hi = mid - 1
        } else if (offset >= end) {
          lo = mid + 1
        } else {
          return mid
        }
      }
      return Math.max(0, Math.min(rowCount - 1, lo))
    },
    itemToRow: (itemIndex: number) => {
      if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= totalItemCount) return -1
      return itemToRowArr[itemIndex]
    },
    itemToColumn: (itemIndex: number) => {
      if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex >= totalItemCount) return -1
      return itemToColArr[itemIndex]
    },
    rowToItem: (rowIndex: number, columnIndex = 0) => {
      if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rowCount) return -1
      if (rowKinds[rowIndex] !== 'items') return -1
      if (!Number.isInteger(columnIndex) || columnIndex < 0 || columnIndex >= rowItemCount[rowIndex]) {
        return -1
      }
      return rowItemStart[rowIndex] + columnIndex
    },
    rowToGroupIndex: (rowIndex: number) => {
      if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rowCount) return -1
      return rowGroupIndex[rowIndex]
    }
  }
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
