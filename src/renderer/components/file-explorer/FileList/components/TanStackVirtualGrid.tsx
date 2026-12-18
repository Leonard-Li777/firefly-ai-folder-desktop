import React, { useMemo } from 'react'
import type { RowLayout } from '@pro/perf/file-list-layout-math'
import { cn } from '../../../../lib/utils'
import type { VirtualListHandle } from '../types'
import { TanStackVirtualScrollShell, type GridReanchorConfig } from './TanStackVirtualScrollShell'

export interface TanStackVirtualGridProps<TData = any> {
  rowLayout: RowLayout
  itemCount: number
  columnCount: number
  columnWidth: number
  rowHeight: number
  estimateSize?: (rowIndex: number) => number
  measureKey: string | number
  gridData: TData
  cellComponent: React.ComponentType<{
    rowIndex: number
    columnIndex: number
    itemIndex?: number
    style: React.CSSProperties
    data: TData
  }>
  getRowKey: (rowIndex: number) => string | number
  overscan?: number
  containerWidth?: number
  listClassName?: string
  initialRect?: { width: number; height: number }
  onScroll?: (scrollTop: number, scrollLeft: number, scrollElement: HTMLElement) => void
  onBeforeLayoutReanchor?: () => void
  reanchorConfig?: GridReanchorConfig
  /** Phase 3 吸顶分组头虚拟行索引列表（严格升序） */
  stickyGroupHeaderRows?: readonly number[]
  /** Phase 3 吸顶分组头固定高度（px，默认 36） */
  stickyGroupHeaderHeight?: number
  /** Phase 3 分组头渲染器（同时用于行内组头与顶部吸顶浮层） */
  renderGroupHeader?: (
    rowIndex: number,
    style: React.CSSProperties,
    isStickyPinned?: boolean
  ) => React.ReactNode
  listRef?: React.Ref<VirtualListHandle>
  outerRef?: React.MutableRefObject<HTMLDivElement | null>
}

export function TanStackVirtualGrid<TData = any>(props: TanStackVirtualGridProps<TData>) {
  'use no memo'

  const {
    rowLayout,
    itemCount,
    columnCount,
    columnWidth,
    rowHeight,
    estimateSize,
    measureKey,
    gridData,
    cellComponent: CellComponent,
    getRowKey,
    overscan = 3,
    containerWidth,
    listClassName,
    initialRect,
    onScroll,
    onBeforeLayoutReanchor,
    reanchorConfig,
    stickyGroupHeaderRows,
    stickyGroupHeaderHeight = 36,
    renderGroupHeader,
    listRef,
    outerRef
  } = props

  const safeCols = Math.max(1, columnCount)

  // 按 (columnCount, columnWidth, rowHeight) 预缓存每列静态 style 对象，防止 GridCell React.memo 击穿
  const columnStyles = useMemo(() => {
    const styles: React.CSSProperties[] = []
    for (let col = 0; col < safeCols; col++) {
      const styleObj: React.CSSProperties = {
        position: 'absolute',
        top: 0,
        left: col * columnWidth,
        width: columnWidth,
        height: rowHeight
      }
      if ((import.meta as any).env?.DEV) {
        Object.freeze(styleObj)
      }
      styles.push(styleObj)
    }
    return styles
  }, [safeCols, columnWidth, rowHeight])

  return (
    <TanStackVirtualScrollShell
      rowLayout={rowLayout}
      itemCount={itemCount}
      estimateSize={estimateSize}
      measureKey={measureKey}
      overscan={overscan}
      getItemKey={getRowKey}
      containerWidth={containerWidth}
      listClassName={cn('overflow-x-hidden', listClassName)}
      initialRect={initialRect}
      onScroll={onScroll}
      onBeforeLayoutReanchor={onBeforeLayoutReanchor}
      reanchorConfig={reanchorConfig}
      stickyGroupHeaderRows={stickyGroupHeaderRows}
      stickyGroupHeaderHeight={stickyGroupHeaderHeight}
      renderStickyOverlay={
        renderGroupHeader
          ? activeRowIdx =>
              renderGroupHeader(
                activeRowIdx,
                { width: '100%', height: stickyGroupHeaderHeight },
                true
              )
          : undefined
      }
      listRef={listRef}
      outerRef={outerRef}
      renderItems={virtualItems =>
        virtualItems.map(vRow => {
          if (rowLayout.rowKind(vRow.index) === 'group-header' && renderGroupHeader) {
            return (
              <React.Fragment key={vRow.key}>
                {renderGroupHeader(
                  vRow.index,
                  {
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: vRow.size,
                    transform: `translateY(${vRow.start}px)`
                  },
                  false
                )}
              </React.Fragment>
            )
          }
          const cells: React.ReactNode[] = []
          for (let col = 0; col < safeCols; col++) {
            const itemIdx = rowLayout.rowToItem(vRow.index, col)
            if (itemIdx < 0) break
            cells.push(
              <CellComponent
                key={col}
                rowIndex={vRow.index}
                columnIndex={col}
                itemIndex={itemIdx}
                style={columnStyles[col]}
                data={gridData}
              />
            )
          }
          return (
            <div
              key={vRow.key}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: vRow.size,
                transform: `translateY(${vRow.start}px)`
              }}
            >
              {cells}
            </div>
          )
        })
      }
    />
  )
}
