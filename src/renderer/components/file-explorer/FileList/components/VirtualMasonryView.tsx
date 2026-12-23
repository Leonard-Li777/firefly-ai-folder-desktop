import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DirectoryItem } from '@firefly/types'
import { t } from '@app/languages'
import {
  DEFAULT_MASONRY_OVERSCAN,
  MasonryHeightMeasurement,
  VirtualMasonryLayout,
  buildVirtualMasonryLayout,
  calibrateMasonryExactHeights,
  getMasonryItemKey,
  queryVisibleMasonryItems
} from '@pro/perf/virtual-masonry-engine'
import { computeWaterfallLayout } from '@pro/perf/file-list-layout-math'
import { PageId } from '../../../../constants/page-ids'
import type { OnboardingBadgeConfig } from '../../../../constants/onboarding-badges'
import { PersistentTooltip } from '../../../common/PersistentTooltip'
import { FileType } from '../types'
import { GridCellInner } from './GridCell'

/** 实测高度缓存上限（FIFO 淘汰，防止长会话浏览多个万级目录无界增长） */
const MEASURED_HEIGHT_CACHE_MAX = 5000

export interface VirtualMasonryViewProps {
  items: (DirectoryItem | FileType)[]
  containerSize: { width: number; height: number }
  gridCardWidth: number
  gridShowFullFileName: boolean
  selectedPathsSet: Set<string>
  activeItem?: FileType | DirectoryItem | null
  showsmartName: boolean
  swapFileNameDisplay: boolean
  refreshKey: number
  workspaceDirectoryPath: string | null
  isImageFile: (ext?: string) => boolean
  getFileIcon: (type: 'file' | 'directory', ext?: string) => React.ReactNode
  formatFileSize: (size?: number) => string
  normalizeForCache: (path: string) => string
  isPathEqual: (p1: string, p2: string) => boolean
  onItemClick: (index: number, e: React.MouseEvent) => void
  onContextMenu: (e: React.MouseEvent, item: any) => void
  onDirectoryChange: (path: string) => void
  onFileSelect: (files: any[], isFromCheckbox: boolean) => void
  onFileDoubleClick?: (file: FileType) => void
  getSelectedFiles?: () => any[]
  getAllFilesInDirectory: (path: string) => any[]
  selectedFiles: any[]
  selectionEnabled?: boolean
  pageId?: PageId
  onScroll: (e: React.UIEvent<HTMLDivElement>) => void
  /** 暴露当前虚拟瀑布流布局表给 useFileListSelection 执行零 Reflow 拖拽框选 */
  masonryLayoutRef: React.MutableRefObject<VirtualMasonryLayout | null>
  /** 视口上下预渲染缓冲区（px），默认 DEFAULT_MASONRY_OVERSCAN */
  overscan?: number
  renderEmptyState: (loadingText: string) => React.ReactNode
  firstItemGuideBadge?: OnboardingBadgeConfig
}

export const VirtualMasonryView: React.FC<VirtualMasonryViewProps> = React.memo(
  ({
    items,
    containerSize,
    gridCardWidth,
    gridShowFullFileName,
    selectedPathsSet,
    activeItem,
    showsmartName,
    swapFileNameDisplay,
    refreshKey,
    workspaceDirectoryPath,
    isImageFile,
    getFileIcon,
    formatFileSize,
    normalizeForCache,
    isPathEqual,
    onItemClick,
    onContextMenu,
    onDirectoryChange,
    onFileSelect,
    onFileDoubleClick,
    getSelectedFiles,
    getAllFilesInDirectory,
    selectedFiles,
    selectionEnabled,
    pageId,
    onScroll,
    masonryLayoutRef,
    overscan = DEFAULT_MASONRY_OVERSCAN,
    renderEmptyState,
    firstItemGuideBadge
  }) => {
    const [scrollTop, setScrollTop] = useState(0)

    const wfMetrics = useMemo(
      () => computeWaterfallLayout(containerSize.width, gridCardWidth),
      [containerSize.width, gridCardWidth]
    )

    const effectiveColumnWidth = Math.max(60, Math.round(wfMetrics.calcColumnWidth))

    // 按影响卡片真实高度的全部显示维度作用域隔离实测缓存（纯 useMemo 派生，避免 render 阶段改写共享 ref）
    const measuredHeightsMap = useMemo(
      () => new Map<string, number>(),
      [
        effectiveColumnWidth,
        gridShowFullFileName,
        refreshKey,
        swapFileNameDisplay,
        showsmartName
      ]
    )

    const baseLayout = useMemo<VirtualMasonryLayout>(
      () =>
        buildVirtualMasonryLayout({
          items,
          containerWidth: containerSize.width,
          columnCount: wfMetrics.columnCount,
          columnWidth: wfMetrics.calcColumnWidth,
          gap: wfMetrics.gap,
          padding: Math.round(wfMetrics.padding / 2),
          gridShowFullFileName,
          measuredHeights: measuredHeightsMap
        }),
      [
        items,
        containerSize.width,
        wfMetrics.columnCount,
        wfMetrics.calcColumnWidth,
        wfMetrics.gap,
        wfMetrics.padding,
        gridShowFullFileName,
        measuredHeightsMap
      ]
    )

    // 绑定来源基线：baseLayout 变更时渲染期即时回落新基线，彻底消除 1 帧过期布局错配
    const [calibratedState, setCalibratedState] = useState<{
      base: VirtualMasonryLayout
      layout: VirtualMasonryLayout
    } | null>(null)

    const activeLayout = calibratedState?.base === baseLayout ? calibratedState.layout : baseLayout
    masonryLayoutRef.current = activeLayout

    const latestItemsRef = useRef(items)
    latestItemsRef.current = items
    const latestBaseLayoutRef = useRef(baseLayout)
    latestBaseLayoutRef.current = baseLayout
    const latestMeasuredMapRef = useRef(measuredHeightsMap)
    latestMeasuredMapRef.current = measuredHeightsMap

    // 共享单实例 ResizeObserver：以零 Reflow 实测每张已挂载卡片的真实 DOM 高度，
    // 并在单帧 rAF 内批量精准校准同列纵向坐标，彻底消除卡片重叠与假等高布局。
    const resizeObserverRef = useRef<ResizeObserver | null>(null)
    const pendingMeasurementsRef = useRef<Map<number, number>>(new Map())
    const pendingBaseRef = useRef<VirtualMasonryLayout | null>(null)
    const flushRafRef = useRef<number | null>(null)
    const observedNodesRef = useRef<Map<number, HTMLDivElement>>(new Map())

    // baseLayout 切换时于提交阶段同步取消挂起 rAF 并清空旧测量队列，杜绝跨目录/跨列宽高度污染；
    // 同时对当前仍挂载的卡片节点重新触发 ResizeObserver 观测（unobserve -> observe），
    // 确保即便卡片 DOM 宽度未变（如 grid 切回 waterfall 后容器/列宽同步、窗口微调、翻页追加或缩放边界夹紧），
    // 浏览器也能在下一布局阶段以零 Reflow 重新上报真实高度，彻底杜绝卡片卡死在 1:1 估算高度而纵向重叠。
    useLayoutEffect(() => {
      if (flushRafRef.current !== null) {
        cancelAnimationFrame(flushRafRef.current)
        flushRafRef.current = null
      }
      pendingMeasurementsRef.current.clear()
      pendingBaseRef.current = null

      const ro = resizeObserverRef.current
      if (ro && observedNodesRef.current.size > 0) {
        observedNodesRef.current.forEach(node => {
          ro.unobserve(node)
          ro.observe(node)
        })
      }
    }, [baseLayout])

    const flushPendingMeasurements = useCallback(() => {
      flushRafRef.current = null
      const pending = pendingMeasurementsRef.current
      const capturedBase = pendingBaseRef.current
      pendingBaseRef.current = null
      if (pending.size === 0) return

      const currentBase = latestBaseLayoutRef.current
      if (capturedBase && capturedBase !== currentBase) {
        pending.clear()
        return
      }

      const batch: MasonryHeightMeasurement[] = []
      pending.forEach((height, index) => {
        batch.push({ index, height })
      })
      pending.clear()

      setCalibratedState(prev => {
        const current = prev?.base === currentBase ? prev.layout : currentBase
        const result = calibrateMasonryExactHeights(current, batch, 1)
        if (!result) return prev
        const curItems = latestItemsRef.current
        const map = latestMeasuredMapRef.current
        for (let i = 0; i < result.applied.length; i++) {
          const { index, height } = result.applied[i]
          if (index < 0 || index >= curItems.length) continue
          const itemKey = getMasonryItemKey(curItems[index], index)
          if (!map.has(itemKey) && map.size >= MEASURED_HEIGHT_CACHE_MAX) {
            const oldestKey = map.keys().next().value
            if (oldestKey !== undefined) {
              map.delete(oldestKey)
            }
          }
          map.set(itemKey, height)
        }
        masonryLayoutRef.current = result.layout
        return { base: currentBase, layout: result.layout }
      })
    }, [masonryLayoutRef])

    useEffect(() => {
      if (typeof ResizeObserver === 'undefined') return
      const ro = new ResizeObserver(entries => {
        let hasUpdate = false
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]
          const el = entry.target as HTMLElement
          const rawIdx = el.getAttribute('data-masonry-index')
          if (rawIdx === null) continue
          const idx = Number(rawIdx)
          if (!Number.isInteger(idx) || idx < 0) continue
          const borderHeight =
            entry.borderBoxSize && entry.borderBoxSize.length > 0
              ? entry.borderBoxSize[0].blockSize
              : entry.contentRect.height
          const nextHeight = Math.ceil(borderHeight)
          if (nextHeight > 0) {
            if (
              pendingBaseRef.current !== null &&
              pendingBaseRef.current !== latestBaseLayoutRef.current
            ) {
              pendingMeasurementsRef.current.clear()
            }
            pendingMeasurementsRef.current.set(idx, nextHeight)
            pendingBaseRef.current = latestBaseLayoutRef.current
            hasUpdate = true
          }
        }
        if (hasUpdate && flushRafRef.current === null) {
          flushRafRef.current = requestAnimationFrame(flushPendingMeasurements)
        }
      })
      resizeObserverRef.current = ro
      observedNodesRef.current.forEach(node => ro.observe(node))
      return () => {
        ro.disconnect()
        resizeObserverRef.current = null
        if (flushRafRef.current !== null) {
          cancelAnimationFrame(flushRafRef.current)
          flushRafRef.current = null
        }
        pendingMeasurementsRef.current.clear()
      }
    }, [flushPendingMeasurements])

    const cardRefCallbacksRef = useRef<Map<number, (el: HTMLDivElement | null) => void>>(new Map())

    const getCardRef = useCallback((index: number) => {
      let cb = cardRefCallbacksRef.current.get(index)
      if (!cb) {
        cb = (el: HTMLDivElement | null) => {
          const prevEl = observedNodesRef.current.get(index)
          if (prevEl === el) return
          if (prevEl) {
            resizeObserverRef.current?.unobserve(prevEl)
            observedNodesRef.current.delete(index)
          }
          if (el) {
            observedNodesRef.current.set(index, el)
            resizeObserverRef.current?.observe(el)
          } else {
            cardRefCallbacksRef.current.delete(index)
          }
        }
        cardRefCallbacksRef.current.set(index, cb)
      }
      return cb
    }, [])

    useEffect(() => {
      return () => {
        masonryLayoutRef.current = null
      }
    }, [masonryLayoutRef])

    const handleContainerScroll = useCallback(
      (e: React.UIEvent<HTMLDivElement>) => {
        const nextTop = e.currentTarget.scrollTop
        setScrollTop(prev => (prev === nextTop ? prev : nextTop))
        onScroll(e)
      },
      [onScroll]
    )

    const effectiveViewportHeight = containerSize.height > 0 ? containerSize.height : 600
    const maxScrollTop = Math.max(
      0,
      activeLayout.totalHeight + activeLayout.paddingTop * 2 - effectiveViewportHeight
    )
    const clampedScrollTop = Math.min(scrollTop, maxScrollTop)
    const visibleEntries = useMemo(
      () =>
        queryVisibleMasonryItems(activeLayout, clampedScrollTop, effectiveViewportHeight, overscan),
      [activeLayout, clampedScrollTop, effectiveViewportHeight, overscan]
    )

    return (
      <div
        className="flex-1 overflow-y-auto p-4 scrollbar-thin"
        data-scroll-container="virtual-masonry"
        onScroll={handleContainerScroll}
      >
        {items.length === 0 ? (
          renderEmptyState(t('正在准备瀑布流...'))
        ) : (
          <div
            className="relative mx-auto"
            style={{
              width: activeLayout.totalWidth,
              height: activeLayout.totalHeight
            }}
          >
            {visibleEntries.map(entry => {
              const item = items[entry.index]
              if (!item) return null
              const itemPath = item.path || ''
              const isSelected = selectedPathsSet.has(normalizeForCache(itemPath))
              const isActive = !!(activeItem?.path && isPathEqual(itemPath, activeItem.path))
              const isDirectory = !!item.isDirectory
              const fileItem = !isDirectory ? (item as FileType) : null
              const showThumbnail = !!(
                fileItem &&
                (Boolean(fileItem.thumbnailPath) ||
                  (typeof isImageFile === 'function' &&
                    (isImageFile(fileItem.extension) ||
                      isImageFile(fileItem.path) ||
                      isImageFile(fileItem.name))))
              )
              const safeItemName = item.name || t('未知文件')

              const cardContent = (
                <GridCellInner
                  item={item}
                  index={entry.index}
                  isSelected={isSelected}
                  isActive={isActive}
                  isDirectory={isDirectory}
                  fileItem={fileItem}
                  showThumbnail={showThumbnail}
                  safeItemName={safeItemName}
                  showsmartName={showsmartName}
                  swapFileNameDisplay={swapFileNameDisplay}
                  gridShowFullFileName={gridShowFullFileName}
                  refreshKey={refreshKey}
                  workspaceDirectoryPath={workspaceDirectoryPath}
                  getFileIcon={getFileIcon}
                  formatFileSize={formatFileSize}
                  normalizeForCache={normalizeForCache}
                  onItemClick={onItemClick}
                  onContextMenu={onContextMenu}
                  onDirectoryChange={onDirectoryChange}
                  onFileSelect={onFileSelect}
                  onFileDoubleClick={onFileDoubleClick}
                  getSelectedFiles={getSelectedFiles}
                  getAllFilesInDirectory={getAllFilesInDirectory}
                  selectedFiles={selectedFiles}
                  itemPath={itemPath}
                  isPathEqual={isPathEqual}
                  viewMode="waterfall"
                  selectionEnabled={selectionEnabled}
                  pageId={pageId}
                  columnWidth={entry.width}
                />
              )

              const guideBadge = entry.index === 0 ? firstItemGuideBadge : undefined

              return (
                <div
                  key={entry.key}
                  data-masonry-index={entry.index}
                  ref={getCardRef(entry.index)}
                  style={{
                    position: 'absolute',
                    left: entry.left,
                    top: entry.top,
                    width: entry.width
                  }}
                >
                  {guideBadge ? (
                    <PersistentTooltip
                      mode="badge"
                      id={guideBadge.id}
                      step={guideBadge.step}
                      position={guideBadge.position}
                      zIndexClassName={guideBadge.zIndexClassName}
                      allowInSearchOverlay={guideBadge.allowInSearchOverlay}
                      triggerClassName="w-full"
                    >
                      {cardContent}
                    </PersistentTooltip>
                  ) : (
                    cardContent
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }
)

VirtualMasonryView.displayName = 'VirtualMasonryView'
