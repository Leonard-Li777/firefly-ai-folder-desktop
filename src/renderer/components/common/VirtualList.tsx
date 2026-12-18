import React, { useEffect, useRef, useState } from 'react'
import * as ReactWindowModule from 'react-window'
import { LogCategory, logger } from '@firefly/shared'
import { observeElementResize } from './SplitPane/resize-state'
import { cn } from '../../lib/utils'

// 静态导入 react-window 兼容 CJS/ESM 与 v1/v2 规范（与 FileList 保持唯一真源）
const ReactWindow: any = (ReactWindowModule as any).default || ReactWindowModule

export const isReactWindowV2 = Boolean(ReactWindow.List || ReactWindowModule.List)

export const ReactWindowList: any = isReactWindowV2
  ? ReactWindow.List || ReactWindowModule.List
  : ReactWindow.FixedSizeList || ReactWindowModule.FixedSizeList || ReactWindow

export const ReactWindowGrid: any = isReactWindowV2
  ? ReactWindow.Grid || ReactWindowModule.Grid
  : ReactWindow.FixedSizeGrid || ReactWindowModule.FixedSizeGrid || ReactWindow

const isReactWindowLoaded = Boolean(ReactWindowList)

export interface VirtualListRowProps<TData = any> {
  index: number
  style: React.CSSProperties
  data: TData
}

interface VirtualListProps<TData = any> {
  /** 总行数 */
  rowCount: number
  /** 固定行高或按索引返回行高的确定性函数 */
  rowHeight: number | ((index: number) => number)
  /** 透传给行组件的共享上下文数据（建议 useMemo 稳定引用） */
  rowData: TData
  /** 行渲染组件（建议提升到模块顶层并用 React.memo 包裹，避免重挂载） */
  rowComponent: React.ComponentType<VirtualListRowProps<TData>>
  /** 视口外预渲染行数，默认 5 */
  overscanCount?: number
  /**
   * 显式指定高度（受控模式，例如 FileList 自行计算高度时直接传入，不额外包裹容器 div）；
   * 省略时自动通过 observeElementResize 测量外层容器尺寸（自适应模式）。
   */
  height?: number
  /** 显式指定宽度；自适应模式下默认使用实测宽度或 '100%' */
  width?: number | string
  /**
   * 自适应模式下，当容器尚未完成布局或处于无布局引擎环境（如 jsdom）导致实测高度为 0 时的兜底视口高度。
   * 传入正数即可确保首帧/测试环境仅渲染有界虚拟窗口而非空白或全量 DOM。
   */
  defaultHeight?: number
  /** 自适应模式外层容器 className */
  className?: string
  /** 传递给内部 react-window 滚动容器的 className */
  listClassName?: string
  /** 传递给 react-window 的列表实例 ref */
  listRef?: React.Ref<any>
  /** react-window v1 兼容 outerRef */
  outerRef?: React.Ref<any>
  /** react-window v1 兼容 itemKey（v2 不支持 rowKey，严禁透传） */
  itemKey?: (index: number, data: TData) => React.Key
  /** 滚动事件回调 */
  onScroll?: (params: any) => void
  /** 自动测量容器的 data-testid */
  'data-testid'?: string
}

/**
 * 通用虚拟滚动列表组件（复用 FileList 的 react-window v1/v2 兼容层 + observeElementResize 尺寸监听）
 *
 * - 受控尺寸模式（传入 `height`）：直接渲染 react-window List，无多余包裹层，兼容 FileList 横向滚动同步。
 * - 自适应尺寸模式（省略 `height`）：自带 `flex-1 min-h-0` 容器并通过 `observeElementResize` 自动响应尺寸变化，
 *   适用于设置页、弹窗等任意需要承载成千上万条数据的长列表。
 */
export function VirtualList<TData = any>({
  rowCount,
  rowHeight,
  rowData,
  rowComponent,
  overscanCount = 5,
  height: controlledHeight,
  width: controlledWidth,
  defaultHeight = 0,
  className,
  listClassName = 'scrollbar-thin overflow-x-hidden',
  listRef,
  outerRef,
  itemKey,
  onScroll,
  'data-testid': dataTestId
}: VirtualListProps<TData>): React.ReactElement | null {
  const isControlledHeight = typeof controlledHeight === 'number'
  const containerRef = useRef<HTMLDivElement>(null)
  const [measuredSize, setMeasuredSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    if (!isReactWindowLoaded) {
      logger.warn(LogCategory.RENDERER, '[VirtualList] react-window 未加载，虚拟列表无法渲染')
    }
  }, [])

  useEffect(() => {
    if (isControlledHeight) return
    const el = containerRef.current
    if (!el) return

    const syncSize = (entry?: ResizeObserverEntry) => {
      const rect = el.getBoundingClientRect()
      const w = Math.round(entry ? entry.contentRect.width : rect.width || el.clientWidth)
      const h = Math.round(entry ? entry.contentRect.height : rect.height || el.clientHeight)
      if (w > 0 && h > 0) {
        setMeasuredSize(prev =>
          prev.width === w && prev.height === h ? prev : { width: w, height: h }
        )
      }
    }

    syncSize()
    const rafId = requestAnimationFrame(() => syncSize())
    const cleanupResize = observeElementResize(el, entry => syncSize(entry))

    return () => {
      cancelAnimationFrame(rafId)
      cleanupResize()
    }
  }, [isControlledHeight])

  const effectiveHeight = isControlledHeight
    ? controlledHeight
    : measuredSize.height > 0
      ? measuredSize.height
      : defaultHeight

  const effectiveWidth =
    controlledWidth !== undefined
      ? controlledWidth
      : measuredSize.width > 0
        ? measuredSize.width
        : '100%'

  const renderList = () => {
    if (!isReactWindowLoaded || effectiveHeight <= 0 || rowCount <= 0) {
      return null
    }

    if (isReactWindowV2) {
      // 注意：react-window v2 的 List 没有 rowKey（v1 的 itemKey 在 v2 也无等价物），
      // 严禁传递多余 prop 以免被透传到根 div 触发 React 警告。
      return (
        <ReactWindowList
          data-testid={isControlledHeight ? dataTestId : undefined}
          defaultHeight={effectiveHeight}
          rowCount={rowCount}
          rowHeight={rowHeight}
          overscanCount={overscanCount}
          className={listClassName}
          style={{
            height: effectiveHeight,
            width: effectiveWidth,
            overflowAnchor: 'none'
          }}
          listRef={listRef}
          rowProps={{ data: rowData }}
          rowComponent={rowComponent}
          onScroll={onScroll}
        />
      )
    }

    return (
      <ReactWindowList
        height={effectiveHeight}
        width={effectiveWidth}
        itemCount={rowCount}
        itemSize={rowHeight}
        overscanCount={overscanCount}
        className={listClassName}
        ref={listRef}
        outerRef={outerRef}
        itemKey={itemKey}
        itemData={rowData}
        onScroll={onScroll}
      >
        {rowComponent}
      </ReactWindowList>
    )
  }

  if (isControlledHeight) {
    return renderList()
  }

  return (
    <div
      ref={containerRef}
      data-testid={dataTestId}
      className={cn('flex-1 min-h-0 overflow-hidden', className)}
    >
      {renderList()}
    </div>
  )
}
