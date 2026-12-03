import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DirectoryItem } from '@firefly/types'
import { t } from '@app/languages'
import {
  DEFAULT_MASONRY_OVERSCAN,
  VirtualMasonryLayout,
  buildVirtualMasonryLayout,
  calibrateMasonryItemHeight,
  getMasonryItemKey,
  queryVisibleMasonryItems
} from '@pro/perf/virtual-masonry-engine'
import { computeWaterfallLayout } from '@pro/perf/file-list-layout-math'
import { PageId } from '../../../../constants/page-ids'
import { FileType } from '../types'
import { GridCellInner } from './GridCell'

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
    renderEmptyState
  }) => {
    const [scrollTop, setScrollTop] = useState(0)
    const measuredHeightsRef = useRef<Map<string, number>>(new Map())
    const prevMeasureScopeRef = useRef({ width: 0, showFull: gridShowFullFileName })

    const wfMetrics = useMemo(
      () => computeWaterfallLayout(containerSize.width, gridCardWidth),
      [containerSize.width, gridCardWidth]
    )

    // 列宽或文件名展示模式变更时清空旧实测高度缓存
    if (
      prevMeasureScopeRef.current.width !== wfMetrics.calcColumnWidth ||
      prevMeasureScopeRef.current.showFull !== gridShowFullFileName
    ) {
      measuredHeightsRef.current = new Map()
      prevMeasureScopeRef.current = {
        width: wfMetrics.calcColumnWidth,
        showFull: gridShowFullFileName
      }
    }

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
          measuredHeights: measuredHeightsRef.current
        }),
      [
        items,
        containerSize.width,
        wfMetrics.columnCount,
        wfMetrics.calcColumnWidth,
        wfMetrics.gap,
        wfMetrics.padding,
        gridShowFullFileName
      ]
    )

    const [calibratedLayout, setCalibratedLayout] = useState<VirtualMasonryLayout | null>(null)

    useEffect(() => {
      setCalibratedLayout(null)
    }, [baseLayout])

    const activeLayout = calibratedLayout ?? baseLayout
    masonryLayoutRef.current = activeLayout

    useEffect(() => {
      return () => {
        masonryLayoutRef.current = null
      }
    }, [masonryLayoutRef])

    const handleImageMeasured = useCallback(
      (index: number, naturalWidth: number, naturalHeight: number) => {
        setCalibratedLayout(prev => {
          const current = prev ?? baseLayout
          const result = calibrateMasonryItemHeight(
            current,
            index,
            naturalWidth,
            naturalHeight,
            gridShowFullFileName
          )
          if (!result) return prev
          const itemKey = getMasonryItemKey(items[index], index)
          measuredHeightsRef.current.set(itemKey, result.calibratedHeight)
          masonryLayoutRef.current = result.layout
          return result.layout
        })
      },
      [baseLayout, gridShowFullFileName, items, masonryLayoutRef]
    )

    const handleContainerScroll = useCallback(
      (e: React.UIEvent<HTMLDivElement>) => {
        const nextTop = e.currentTarget.scrollTop
        setScrollTop(prev => (prev === nextTop ? prev : nextTop))
        onScroll(e)
      },
      [onScroll]
    )

    const effectiveViewportHeight = containerSize.height > 0 ? containerSize.height : 600
    const visibleEntries = useMemo(
      () => queryVisibleMasonryItems(activeLayout, scrollTop, effectiveViewportHeight, overscan),
      [activeLayout, scrollTop, effectiveViewportHeight, overscan]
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

              return (
                <div
                  key={entry.key}
                  data-masonry-index={entry.index}
                  style={{
                    position: 'absolute',
                    left: entry.left,
                    top: entry.top,
                    width: entry.width
                  }}
                >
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
                    onImageMeasured={handleImageMeasured}
                  />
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
