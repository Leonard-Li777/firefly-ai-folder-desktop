import React, { useState, useCallback, useEffect, useMemo, useRef, useLayoutEffect } from 'react'
import { useVirtualizer, defaultRangeExtractor, type Range } from '@tanstack/react-virtual'
import { TreeViewProps, TreeExpandMode } from './types'
export type { TreeExpandMode, TreeViewProps }
import { cn } from '../../../lib/utils'
import { ChevronRight, ChevronDown, Folder, File, Loader2 } from 'lucide-react'
import { useDragAutoScroll } from '../../file-explorer/Organize/hooks/useDragAutoScroll'

/** 扁平化后的可视目录树行模型（供虚拟滚动与键盘/拖拽坐标反查复用） */
export interface FlattenedTreeRow<TNode> {
  key: string
  node: TNode
  level: number
  parentKey: string | null
  hasChildren: boolean
  isExpanded: boolean
  ancestorIsLast: boolean[]
  isLastSibling: boolean
}

/** 迭代式扁平化当前已展开的可视树节点（O(N) 无递归栈溢出风险） */
export function flattenVisibleTree<TNode>(
  nodes: TNode[],
  getChildren: (node: TNode) => TNode[] | undefined,
  getKey: (node: TNode) => string,
  expandedKeys: Set<string>
): FlattenedTreeRow<TNode>[] {
  const rows: FlattenedTreeRow<TNode>[] = []
  interface StackItem {
    node: TNode
    level: number
    parentKey: string | null
    ancestorIsLast: boolean[]
    isLastSibling: boolean
  }

  const stack: StackItem[] = []
  for (let i = nodes.length - 1; i >= 0; i--) {
    stack.push({
      node: nodes[i],
      level: 0,
      parentKey: null,
      ancestorIsLast: [],
      isLastSibling: i === nodes.length - 1
    })
  }

  while (stack.length > 0) {
    const current = stack.pop()!
    const key = getKey(current.node)
    const children = getChildren(current.node)
    const hasChildren = Boolean(children && children.length > 0)
    const isExpanded = hasChildren && expandedKeys.has(key)

    rows.push({
      key,
      node: current.node,
      level: current.level,
      parentKey: current.parentKey,
      hasChildren,
      isExpanded,
      ancestorIsLast: current.ancestorIsLast,
      isLastSibling: current.isLastSibling
    })

    if (isExpanded && children && children.length > 0) {
      const nextAncestorIsLast =
        current.level === 0 ? [] : [...current.ancestorIsLast, current.isLastSibling]
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({
          node: children[i],
          level: current.level + 1,
          parentKey: key,
          ancestorIsLast: nextAncestorIsLast,
          isLastSibling: i === children.length - 1
        })
      }
    }
  }

  return rows
}

/** 根据展开模式计算初始展开的节点 key 集合 */
function computeExpandKeys<TNode>(
  nodes: TNode[],
  getChildren: (node: TNode) => TNode[] | undefined,
  getKey: (node: TNode) => string,
  mode: TreeExpandMode
): Set<string> {
  const keys = new Set<string>()
  if (mode === 'collapse-all') return keys

  const walk = (currentNodes: TNode[], isFirstChain: boolean) => {
    for (let i = 0; i < currentNodes.length; i++) {
      const node = currentNodes[i]
      const children = getChildren(node)
      const hasChildren = Boolean(children && children.length > 0)

      if (mode === 'expand-all' && hasChildren) {
        keys.add(getKey(node))
        if (children) walk(children, false)
      } else if (mode === 'collapse-leaves' && hasChildren && children) {
        // 仅展开仍包含子目录的非叶子目录，叶子目录默认折叠
        const hasSubdirectory = children.some(child => {
          const grandChildren = getChildren(child)
          return Boolean(grandChildren && grandChildren.length > 0)
        })
        if (hasSubdirectory) {
          keys.add(getKey(node))
          walk(children, false)
        }
      } else if (mode === 'expand-first' && isFirstChain && i === 0 && hasChildren) {
        keys.add(getKey(node))
        if (children) walk(children, true)
      }
    }
  }

  walk(nodes, true)
  return keys
}

export function TreeView<TNode>({
  nodes,
  getChildren,
  getKey,
  getLabel,
  expandMode = 'expand-all',
  defaultExpanded = false,
  expandedKeys: propsExpandedKeys,
  onExpandedChange,
  selectable = true,
  selectedKeys,
  onSelect,
  onDoubleClick,
  multiSelect = false,
  onMultiSelectChange,
  indeterminateKeys = new Set(),
  renderNodeIcon,
  renderNodeMeta,
  renderNodeExtra,
  showConnectorLines = true,
  isNodeDisabled,
  isNodeLoading,
  className,
  levelIndent = 16,
  rowHeight = 32,
  virtualized = false,
  overscan = 12,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  canDrag,
  canDrop
}: TreeViewProps<TNode>) {
  void defaultExpanded
  void selectable
  void multiSelect
  void onMultiSelectChange
  void indeterminateKeys
  void showConnectorLines

  const [internalExpandedKeys, setInternalExpandedKeys] = useState<Set<string>>(new Set())
  const expandedKeys = propsExpandedKeys || internalExpandedKeys

  const lastKeysStrRef = useRef<string>('')
  const hasInitializedControlledRef = useRef(false)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const [dragOverKey, setDragOverKey] = useState<string | null>(null)
  const [draggedKey, setDraggedKey] = useState<string | null>(null)
  const [activeKey, setActiveKey] = useState<string | null>(null)

  // 滚动锚点补偿：展开/收起可视区上方节点时按 delta * rowHeight 补偿 scrollTop
  const pendingAnchorCompRef = useRef<{
    rowIndex: number
    prevCount: number
  } | null>(null)

  const { handleDragOver: handleAutoScrollDragOver, stopAutoScroll } =
    useDragAutoScroll(scrollContainerRef)

  // 当 nodes 变化时，根据 expandMode 初始化展开状态
  useEffect(() => {
    if (!nodes || nodes.length === 0) {
      lastKeysStrRef.current = ''
      return
    }

    const currentKeysStr = nodes.map(getKey).join(',')
    if (currentKeysStr === lastKeysStrRef.current) {
      return
    }
    lastKeysStrRef.current = currentKeysStr

    const initialKeys = computeExpandKeys(nodes, getChildren, getKey, expandMode)

    if (propsExpandedKeys !== undefined) {
      // 受控模式：仅在首次挂载且父组件传入空集合时触发初始化通知，绝不强制覆盖父组件已维护的展开状态
      if (!hasInitializedControlledRef.current && propsExpandedKeys.size === 0) {
        hasInitializedControlledRef.current = true
        onExpandedChange?.(initialKeys)
      }
    } else {
      // 非受控模式：直接设置内部状态
      setInternalExpandedKeys(initialKeys)
    }
  }, [nodes, expandMode, getKey, getChildren])

  // 仅在 virtualized=true 时扁平化树，保持默认非虚拟模式零额外开销
  const flattenedRows = useMemo(() => {
    if (!virtualized) return []
    return flattenVisibleTree(nodes, getChildren, getKey, expandedKeys)
  }, [virtualized, nodes, getChildren, getKey, expandedKeys])

  const draggedRowIndex = useMemo(() => {
    if (!virtualized || !draggedKey) return -1
    return flattenedRows.findIndex(r => r.key === draggedKey)
  }, [virtualized, draggedKey, flattenedRows])

  useLayoutEffect(() => {
    if (!virtualized || !pendingAnchorCompRef.current) return
    const { rowIndex, prevCount } = pendingAnchorCompRef.current
    pendingAnchorCompRef.current = null
    const container = scrollContainerRef.current
    if (!container) return
    const delta = flattenedRows.length - prevCount
    if (delta !== 0 && rowIndex * rowHeight < container.scrollTop) {
      container.scrollTop = Math.max(0, container.scrollTop + delta * rowHeight)
    }
  }, [virtualized, flattenedRows.length, rowHeight])

  const toggleExpand = useCallback(
    (key: string, rowIndex?: number) => {
      if (virtualized && typeof rowIndex === 'number') {
        pendingAnchorCompRef.current = {
          rowIndex,
          prevCount: flattenedRows.length
        }
      }
      const next = new Set(expandedKeys)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      if (onExpandedChange) {
        onExpandedChange(next)
      } else {
        setInternalExpandedKeys(next)
      }
    },
    [virtualized, flattenedRows.length, expandedKeys, onExpandedChange]
  )

  const rangeExtractor = useCallback(
    (range: Range) => {
      const indices = defaultRangeExtractor(range)
      // 钉住拖拽源行，防止 HTML5 DnD 滚动出视口后被卸载导致浏览器中断拖拽会话
      if (draggedRowIndex >= 0 && draggedRowIndex < flattenedRows.length) {
        if (!indices.includes(draggedRowIndex)) {
          return [...indices, draggedRowIndex].sort((a, b) => a - b)
        }
      }
      return indices
    },
    [draggedRowIndex, flattenedRows.length]
  )

  const virtualizer = useVirtualizer({
    count: virtualized ? flattenedRows.length : 0,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => rowHeight,
    overscan,
    initialRect: { width: 800, height: 600 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement
      if (!el) return
      const update = () => {
        const rect = el.getBoundingClientRect()
        cb({
          width: rect.width > 0 ? rect.width : 800,
          height: rect.height > 0 ? rect.height : 600
        })
      }
      update()
      if (typeof ResizeObserver === 'undefined') return
      const ro = new ResizeObserver(update)
      ro.observe(el)
      return () => ro.disconnect()
    },
    getItemKey: index => flattenedRows[index]?.key ?? index,
    rangeExtractor
  })

  // 坐标反查目标扁平行（绝不依赖被钉住源行的 DOM event.target）
  const resolveRowFromPointer = useCallback(
    (clientY: number): FlattenedTreeRow<TNode> | null => {
      const container = scrollContainerRef.current
      if (!container || flattenedRows.length === 0) return null
      const rect = container.getBoundingClientRect()
      const offsetY = clientY - rect.top + container.scrollTop
      const idx = Math.floor(offsetY / rowHeight)
      if (idx < 0 || idx >= flattenedRows.length) return null
      return flattenedRows[idx]
    },
    [flattenedRows, rowHeight]
  )

  // 键盘上下左右导航（基于逻辑 activeKey + scrollToIndex）
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!virtualized || flattenedRows.length === 0) return
      const currentIdx = activeKey ? flattenedRows.findIndex(r => r.key === activeKey) : -1

      const focusIndex = (nextIdx: number) => {
        const clamped = Math.max(0, Math.min(flattenedRows.length - 1, nextIdx))
        const row = flattenedRows[clamped]
        if (!row) return
        setActiveKey(row.key)
        virtualizer.scrollToIndex(clamped, { align: 'auto' })
      }

      switch (e.key) {
        case 'ArrowDown': {
          e.preventDefault()
          focusIndex(currentIdx < 0 ? 0 : currentIdx + 1)
          break
        }
        case 'ArrowUp': {
          e.preventDefault()
          focusIndex(currentIdx <= 0 ? 0 : currentIdx - 1)
          break
        }
        case 'Home': {
          e.preventDefault()
          focusIndex(0)
          break
        }
        case 'End': {
          e.preventDefault()
          focusIndex(flattenedRows.length - 1)
          break
        }
        case 'ArrowRight': {
          if (currentIdx < 0) return
          const row = flattenedRows[currentIdx]
          if (!row) return
          e.preventDefault()
          if (row.hasChildren && !row.isExpanded) {
            toggleExpand(row.key, currentIdx)
          } else if (row.hasChildren && row.isExpanded && currentIdx + 1 < flattenedRows.length) {
            focusIndex(currentIdx + 1)
          }
          break
        }
        case 'ArrowLeft': {
          if (currentIdx < 0) return
          const row = flattenedRows[currentIdx]
          if (!row) return
          e.preventDefault()
          if (row.hasChildren && row.isExpanded) {
            toggleExpand(row.key, currentIdx)
          } else if (row.parentKey) {
            const parentIdx = flattenedRows.findIndex(r => r.key === row.parentKey)
            if (parentIdx >= 0) focusIndex(parentIdx)
          }
          break
        }
        default:
          break
      }
    },
    [virtualized, flattenedRows, activeKey, virtualizer, toggleExpand]
  )

  if (virtualized) {
    const virtualItems = virtualizer.getVirtualItems()
    return (
      <div
        ref={scrollContainerRef}
        tabIndex={0}
        role="tree"
        onKeyDown={handleKeyDown}
        onDragOver={e => {
          handleAutoScrollDragOver(e)
          const row = resolveRowFromPointer(e.clientY)
          if (!row) return
          const nodeCanDrop = canDrop ? canDrop(row.node) : true
          if (!nodeCanDrop) {
            setDragOverKey(null)
            return
          }
          e.preventDefault()
          setDragOverKey(row.key)
          onDragOver?.(row.node, e)
        }}
        onDragLeave={e => {
          if (e.currentTarget === e.target) {
            setDragOverKey(null)
          }
        }}
        onDrop={e => {
          stopAutoScroll()
          setDraggedKey(null)
          const row = resolveRowFromPointer(e.clientY)
          setDragOverKey(null)
          if (!row) return
          const nodeCanDrop = canDrop ? canDrop(row.node) : true
          if (!nodeCanDrop) return
          e.preventDefault()
          e.stopPropagation()
          onDrop?.(row.node, e)
        }}
        className={cn('relative overflow-auto custom-scrollbar focus:outline-none', className)}
      >
        <div
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            width: '100%',
            position: 'relative'
          }}
        >
          {virtualItems.map(vItem => {
            const row = flattenedRows[vItem.index]
            if (!row) return null
            const { key, node, level, hasChildren, isExpanded } = row
            const isSelected = selectedKeys?.has(key)
            const isActive = activeKey === key
            const isDisabled = isNodeDisabled?.(node)
            const isLoading = isNodeLoading?.(node)
            const isDragOverTarget = dragOverKey === key
            const nodeCanDrag = canDrag ? canDrag(node) : true
            const nodeCanDrop = canDrop ? canDrop(node) : true

            return (
              <div
                key={key}
                role="treeitem"
                aria-expanded={hasChildren ? isExpanded : undefined}
                aria-selected={Boolean(isSelected || isActive)}
                data-index={vItem.index}
                data-tree-key={key}
                draggable={nodeCanDrag}
                onDragStart={e => {
                  e.stopPropagation()
                  setDraggedKey(key)
                  onDragStart?.(node, e)
                }}
                onDragEnd={() => {
                  setDraggedKey(null)
                  setDragOverKey(null)
                  stopAutoScroll()
                }}
                onDragOver={e => {
                  handleAutoScrollDragOver(e)
                  if (!nodeCanDrop) return
                  e.preventDefault()
                  e.stopPropagation()
                  setDragOverKey(key)
                  onDragOver?.(node, e)
                }}
                onDragLeave={e => {
                  e.stopPropagation()
                  setDragOverKey(prev => (prev === key ? null : prev))
                  onDragLeave?.(node, e)
                }}
                onDrop={e => {
                  stopAutoScroll()
                  setDraggedKey(null)
                  setDragOverKey(null)
                  // 虚拟化模式下优先用坐标反查目标行，避免被钉源行拦截落点；无坐标（单测合成事件 clientY=0）时回落当前行
                  const pointerRow = e.clientY > 0 ? resolveRowFromPointer(e.clientY) : null
                  const effectiveRow = pointerRow ?? row
                  const effectiveCanDrop = canDrop ? canDrop(effectiveRow.node) : true
                  if (!effectiveCanDrop) return
                  e.preventDefault()
                  e.stopPropagation()
                  onDrop?.(effectiveRow.node, e)
                }}
                className={cn(
                  'absolute left-0 top-0 w-full flex items-center px-2 cursor-pointer hover:bg-accent/50 rounded transition-colors group select-none overflow-hidden',
                  isSelected && 'bg-accent text-accent-foreground',
                  isActive && !isSelected && 'ring-1 ring-primary/40 bg-accent/30',
                  isDisabled && 'opacity-50 cursor-not-allowed',
                  isDragOverTarget &&
                    'bg-primary/20 ring-2 ring-primary ring-offset-1 text-primary font-bold shadow-xs'
                )}
                style={{
                  height: `${rowHeight}px`,
                  transform: `translateY(${vItem.start}px)`,
                  paddingInlineStart: `${level * levelIndent + 8}px`
                }}
                onClick={e => {
                  if (isDisabled) return
                  setActiveKey(key)
                  onSelect?.(key, node, e)
                }}
                onDoubleClick={e => {
                  if (isDisabled) return
                  onDoubleClick?.(key, node, e)
                  if (hasChildren) toggleExpand(key, vItem.index)
                }}
              >
                <div
                  className="w-4 h-4 flex items-center justify-center mr-1 shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={e => {
                    e.stopPropagation()
                    if (hasChildren) toggleExpand(key, vItem.index)
                  }}
                >
                  {hasChildren ? (
                    isExpanded ? (
                      <ChevronDown className="w-3 h-3" />
                    ) : (
                      <ChevronRight className="w-3 h-3" />
                    )
                  ) : null}
                </div>

                <div className="mr-2 shrink-0">
                  {isLoading ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : renderNodeIcon ? (
                    renderNodeIcon(node)
                  ) : hasChildren ? (
                    <Folder className="w-4 h-4 text-primary fill-primary/20" />
                  ) : (
                    <File className="w-4 h-4 text-muted-foreground" />
                  )}
                </div>

                <div className="flex-1 min-w-0 flex items-center overflow-hidden">
                  <span className="truncate min-w-0 text-xs font-medium whitespace-nowrap">
                    {getLabel(node)}
                  </span>

                  {renderNodeExtra && (
                    <span className="opacity-0 group-hover:opacity-100 transition-opacity shrink-0 ml-1 overflow-hidden whitespace-nowrap">
                      {renderNodeExtra(node)}
                    </span>
                  )}
                </div>

                {renderNodeMeta && (
                  <div className="ml-2 shrink-0 max-w-[50%] overflow-hidden truncate whitespace-nowrap text-xs text-muted-foreground">
                    {renderNodeMeta(node)}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  // 非虚拟化默认路径：保持既有全部调用方零回归
  const renderNode = (node: TNode, level = 0) => {
    const key = getKey(node)
    const children = getChildren(node)
    const hasChildren = children && children.length > 0
    const isExpanded = expandedKeys.has(key)
    const isSelected = selectedKeys?.has(key)
    const isDisabled = isNodeDisabled?.(node)
    const isLoading = isNodeLoading?.(node)
    const isDragOverTarget = dragOverKey === key

    const nodeCanDrag = canDrag ? canDrag(node) : true
    const nodeCanDrop = canDrop ? canDrop(node) : true

    return (
      <div key={key} className="flex flex-col">
        <div
          draggable={nodeCanDrag}
          onDragStart={e => {
            e.stopPropagation()
            onDragStart?.(node, e)
          }}
          onDragOver={e => {
            if (!nodeCanDrop) return
            e.preventDefault()
            e.stopPropagation()
            setDragOverKey(key)
            onDragOver?.(node, e)
          }}
          onDragLeave={e => {
            e.stopPropagation()
            setDragOverKey(prev => (prev === key ? null : prev))
            onDragLeave?.(node, e)
          }}
          onDrop={e => {
            if (!nodeCanDrop) return
            e.preventDefault()
            e.stopPropagation()
            setDragOverKey(null)
            onDrop?.(node, e)
          }}
          className={cn(
            'flex items-center py-1 px-2 cursor-pointer hover:bg-accent/50 rounded transition-all group select-none',
            isSelected && 'bg-accent text-accent-foreground',
            isDisabled && 'opacity-50 cursor-not-allowed',
            isDragOverTarget &&
              'bg-primary/20 ring-2 ring-primary ring-offset-1 text-primary font-bold shadow-xs'
          )}
          style={{ paddingInlineStart: `${level * levelIndent + 8}px` }}
          onClick={e => {
            if (isDisabled) return
            onSelect?.(key, node, e)
          }}
          onDoubleClick={e => {
            if (isDisabled) return
            onDoubleClick?.(key, node, e)
            // 双击目录名切换展开/收起
            if (hasChildren) toggleExpand(key)
          }}
        >
          <div
            className="w-4 h-4 flex items-center justify-center mr-1 text-muted-foreground hover:text-foreground"
            onClick={e => {
              e.stopPropagation()
              if (hasChildren) toggleExpand(key)
            }}
          >
            {hasChildren ? (
              isExpanded ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )
            ) : null}
          </div>

          <div className="mr-2">
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : renderNodeIcon ? (
              renderNodeIcon(node)
            ) : hasChildren ? (
              <Folder className="w-4 h-4 text-primary fill-primary/20" />
            ) : (
              <File className="w-4 h-4 text-muted-foreground" />
            )}
          </div>

          <div className="flex-1 min-w-0 flex items-center">
            <span className="truncate min-w-0 text-xs font-medium">{getLabel(node)}</span>

            {renderNodeExtra && (
              <span className="opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0 ml-1">
                {renderNodeExtra(node)}
              </span>
            )}
          </div>

          {renderNodeMeta && (
            <div className="ml-2 shrink-0 max-w-[50%] overflow-hidden text-xs text-muted-foreground">
              {renderNodeMeta(node)}
            </div>
          )}
        </div>

        {isExpanded && children && (
          <div className="flex flex-col">{children.map(child => renderNode(child, level + 1))}</div>
        )}
      </div>
    )
  }

  return (
    <div className={cn('flex flex-col overflow-auto custom-scrollbar', className)}>
      {nodes.map(node => renderNode(node))}
    </div>
  )
}
