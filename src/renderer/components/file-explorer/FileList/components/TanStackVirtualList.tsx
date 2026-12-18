import React from 'react'
import type { RowLayout } from '@pro/perf/file-list-layout-math'
import { cn } from '../../../../lib/utils'
import type { VirtualListHandle } from '../types'
import { TanStackVirtualScrollShell } from './TanStackVirtualScrollShell'

export interface TanStackVirtualListProps<TData = any> {
  rowLayout: RowLayout
  rowCount: number
  /** 业务条目总数（用于 scrollToItem 越界守卫；分组折叠时可能大于 rowLayout.rowCount，默认回退至 rowCount） */
  itemCount?: number
  estimateSize?: (rowIndex: number) => number
  measureKey: string | number
  rowData: TData
  rowComponent: React.ComponentType<{
    index: number
    virtualRowIndex?: number
    style: React.CSSProperties
    data: TData
    measureRef?: (node: Element | null) => void
  }>
  viewMode?: 'list' | 'search-list'
  /** 是否启用按行动态 DOM 测高（search-list 默认开启以支持折行与展开，list 默认关闭保持定高零开销） */
  dynamicRowHeight?: boolean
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
    itemCount,
    estimateSize,
    measureKey,
    rowData,
    rowComponent: RowComponent,
    viewMode = 'list',
    dynamicRowHeight,
    stickyGroupHeaderRows,
    stickyGroupHeaderHeight = 36,
    renderGroupHeader,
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
  const useDynamicHeight = dynamicRowHeight ?? isSearchList
  const resolvedClassName = cn(listClassName, isSearchList && 'overflow-x-hidden')

  return (
    <TanStackVirtualScrollShell
      rowLayout={rowLayout}
      itemCount={itemCount ?? rowCount}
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
      dynamicRowHeight={useDynamicHeight}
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
      renderItems={(virtualItems, measureElement) =>
        virtualItems.map(vRow => {
          const isGroupHeader = rowLayout.rowKind(vRow.index) === 'group-header'
          if (isGroupHeader && renderGroupHeader) {
            return (
              <React.Fragment key={vRow.key}>
                {renderGroupHeader(
                  vRow.index,
                  {
                    position: 'absolute',
                    top: 0,
                    insetInlineStart: 0,
                    width: '100%',
                    height: vRow.size,
                    transform: `translateY(${vRow.start}px)`
                  },
                  false
                )}
              </React.Fragment>
            )
          }
          const itemIndex = rowLayout.rowToItem(vRow.index, 0)
          if (itemIndex < 0) return null
          return (
            <RowComponent
              key={vRow.key}
              index={itemIndex}
              virtualRowIndex={vRow.index}
              measureRef={useDynamicHeight ? measureElement : undefined}
              style={{
                position: 'absolute',
                top: 0,
                insetInlineStart: 0,
                ...(useDynamicHeight ? {} : { height: vRow.size }),
                transform: `translateY(${vRow.start}px)`
              }}
              data={rowData}
            />
          )
        })
      }
    />
  )
}
