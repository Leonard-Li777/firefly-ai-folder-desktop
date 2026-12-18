import React from 'react'
import type { RowLayout } from '@pro/perf/file-list-layout-math'
import { cn } from '../../../../lib/utils'
import type { VirtualListHandle } from '../types'
import { TanStackVirtualScrollShell } from './TanStackVirtualScrollShell'

export interface TanStackVirtualListProps<TData = any> {
  rowLayout: RowLayout
  rowCount: number
  estimateSize?: (rowIndex: number) => number
  measureKey: string | number
  rowData: TData
  rowComponent: React.ComponentType<{
    index: number
    style: React.CSSProperties
    data: TData
  }>
  viewMode?: 'list' | 'search-list'
  contentWidth?: number
  containerWidth?: number
  overscan?: number
  getItemKey: (rowIndex: number) => string | number
  listClassName?: string
  initialRect?: { width: number; height: number }
  onScroll?: (scrollTop: number, scrollLeft: number, scrollElement: HTMLElement) => void
  onVerticalScrollbarWidthChange?: (widthPx: number) => void
  onBeforeLayoutReanchor?: () => void
  listRef?: React.Ref<VirtualListHandle>
  outerRef?: React.MutableRefObject<HTMLDivElement | null>
}

export function TanStackVirtualList<TData = any>(props: TanStackVirtualListProps<TData>) {
  'use no memo'

  const {
    rowLayout,
    rowCount,
    estimateSize,
    measureKey,
    rowData,
    rowComponent: RowComponent,
    viewMode = 'list',
    contentWidth,
    containerWidth,
    overscan = 10,
    getItemKey,
    listClassName,
    initialRect,
    onScroll,
    onVerticalScrollbarWidthChange,
    onBeforeLayoutReanchor,
    listRef,
    outerRef
  } = props

  const isSearchList = viewMode === 'search-list'
  const resolvedClassName = cn(listClassName, isSearchList && 'overflow-x-hidden')

  return (
    <TanStackVirtualScrollShell
      rowLayout={rowLayout}
      itemCount={rowCount}
      estimateSize={estimateSize}
      measureKey={measureKey}
      overscan={overscan}
      getItemKey={getItemKey}
      contentWidth={isSearchList ? undefined : contentWidth}
      containerWidth={containerWidth}
      listClassName={resolvedClassName}
      initialRect={initialRect}
      onScroll={onScroll}
      onVerticalScrollbarWidthChange={onVerticalScrollbarWidthChange}
      onBeforeLayoutReanchor={onBeforeLayoutReanchor}
      listRef={listRef}
      outerRef={outerRef}
      renderItems={virtualItems =>
        virtualItems.map(vRow => (
          <RowComponent
            key={vRow.key}
            index={vRow.index}
            style={{
              position: 'absolute',
              top: 0,
              insetInlineStart: 0,
              height: vRow.size,
              transform: `translateY(${vRow.start}px)`
            }}
            data={rowData}
          />
        ))
      }
    />
  )
}
