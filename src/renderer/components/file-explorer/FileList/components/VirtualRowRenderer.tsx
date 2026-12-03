import { LogCategory, logger, formatDateTimeShort } from '@firefly/shared'

import { Checkbox } from '../../../ui/checkbox'
import { FileType } from '../types'
import React, { useRef, useLayoutEffect } from 'react'
import { cn } from '../../../../lib/utils'
import { AnalysisStatus, getQualityScoreStars } from '@firefly/types'
import { t } from '@app/languages'
import { toast } from '../../../common/Toast'
import { getPreviewRouteType, getExtFromSmartName } from '../../../../lib/preview-utils'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { useDragSelectStore } from '../../../../stores/drag-select-store'
import { renderAnalysisStatus } from './RowRenderer'
import { PageId, PAGE_IDS } from '../../../../constants/page-ids'
import { checkIsUnit, getUnitTypeLabel, getUnitTheme, getUnitTooltip } from '../utils'
import { useFileQueueState } from '../../../../stores/analysis-queue-store'
import { SystemFileIcon } from '../../../common/SystemFileIcon'
import { HighlightTextPure } from '../../../common/HighlightText'
import { FileRowThumbnail } from './FileRowThumbnail'
import { SearchListCardPure } from './SearchListCard'
import { handleNativeFileDragStart } from './native-drag-utils'

interface VirtualRowRendererInnerProps {
  item: any
  index: number
  isSelected: boolean
  isActive: boolean
  isDirectory: boolean
  fileItem: FileType | null
  safeItemName: string
  showsmartName: boolean
  swapFileNameDisplay: boolean
  shouldShowField: (field: string) => boolean
  showAnalysisStatus: boolean
  formatFileSize: (size?: number) => string
  onItemClick: (index: number, e: React.MouseEvent) => void
  onContextMenu: (e: React.MouseEvent, item: any) => void
  onDirectoryChange: (path: string) => void
  onFileSelect: (files: any[], isFromCheckbox: boolean) => void
  getSelectedFiles?: () => any[]
  getAllFilesInDirectory: (path: string) => any[]
  selectedFiles: any[]
  itemPath: string
  isPathEqual: (p1: string, p2: string) => boolean
  tags: string[]
  columnWidths: Record<string, number>
  totalWidth: number
  selectionEnabled?: boolean
  pageId?: PageId
  gridCardWidth?: number
  listFontSize?: number
  viewMode?: string
  /** 搜索卡片双击打开回调（可选；缺省时由 Inner 回退预览/系统打开） */
  onFileDoubleClick?: (file: FileType) => void
  containerWidth?: number
  /** 当前工作区目录路径（用于卡片缩略图拼接绝对物理路径） */
  workspaceDirectoryPath?: string | null
  /** 搜索列表动态行高（88~240px，默认 104px） */
  searchListRowHeight?: number
  searchKeyword?: string
  searchTokens?: string[]
  isFreeTier?: boolean
}

const areEqual = (
  prevProps: VirtualRowRendererInnerProps,
  nextProps: VirtualRowRendererInnerProps
) => {
  // Check basic properties
  if (
    prevProps.isSelected !== nextProps.isSelected ||
    prevProps.isActive !== nextProps.isActive ||
    prevProps.index !== nextProps.index ||
    prevProps.itemPath !== nextProps.itemPath ||
    prevProps.workspaceDirectoryPath !== nextProps.workspaceDirectoryPath ||
    prevProps.searchListRowHeight !== nextProps.searchListRowHeight ||
    prevProps.showsmartName !== nextProps.showsmartName ||
    prevProps.swapFileNameDisplay !== nextProps.swapFileNameDisplay ||
    prevProps.totalWidth !== nextProps.totalWidth ||
    prevProps.containerWidth !== nextProps.containerWidth ||
    prevProps.item?.name !== nextProps.item?.name ||
    prevProps.fileItem?.smartName !== nextProps.fileItem?.smartName ||
    prevProps.fileItem?.description !== nextProps.fileItem?.description ||
    prevProps.item?.modifiedAt !== nextProps.item?.modifiedAt ||
    prevProps.item?.size !== nextProps.item?.size ||
    prevProps.fileItem?.qualityScore !== nextProps.fileItem?.qualityScore ||
    // 搜索列表卡片依赖的字段，变化时需失效 memo
    prevProps.fileItem?.snippet !== nextProps.fileItem?.snippet ||
    prevProps.fileItem?.matchType !== nextProps.fileItem?.matchType ||
    prevProps.fileItem?.similarity !== nextProps.fileItem?.similarity ||
    prevProps.fileItem?.isUnanalyzed !== nextProps.fileItem?.isUnanalyzed ||
    prevProps.fileItem?.matchedChunk !== nextProps.fileItem?.matchedChunk ||
    prevProps.fileItem?.matchedChunks !== nextProps.fileItem?.matchedChunks ||
    prevProps.fileItem?.multimodalContent !== nextProps.fileItem?.multimodalContent ||
    prevProps.fileItem?.thumbnailPath !== nextProps.fileItem?.thumbnailPath ||
    prevProps.fileItem?.tags !== nextProps.fileItem?.tags ||
    prevProps.fileItem?.fusedTags !== nextProps.fileItem?.fusedTags ||
    prevProps.fileItem?.virtualRowKey !== nextProps.fileItem?.virtualRowKey ||
    prevProps.fileItem?.chunkRowIndex !== nextProps.fileItem?.chunkRowIndex ||
    prevProps.onFileSelect !== nextProps.onFileSelect ||
    prevProps.getSelectedFiles !== nextProps.getSelectedFiles ||
    prevProps.selectionEnabled !== nextProps.selectionEnabled ||
    prevProps.listFontSize !== nextProps.listFontSize ||
    prevProps.viewMode !== nextProps.viewMode ||
    prevProps.searchKeyword !== nextProps.searchKeyword ||
    prevProps.searchTokens !== nextProps.searchTokens ||
    prevProps.isFreeTier !== nextProps.isFreeTier
  ) {
    return false
  }

  // Optimized columnWidths comparison
  if (prevProps.columnWidths !== nextProps.columnWidths) {
    const prevKeys = Object.keys(prevProps.columnWidths)
    const nextKeys = Object.keys(nextProps.columnWidths)
    if (prevKeys.length !== nextKeys.length) return false
    for (const key of prevKeys) {
      if (prevProps.columnWidths[key] !== nextProps.columnWidths[key]) {
        return false
      }
    }
  }

  return true
}

const VirtualRowRendererInner = React.memo((props: VirtualRowRendererInnerProps) => {
  const {
    item,
    index,
    isSelected,
    isActive,
    isDirectory,
    fileItem,
    safeItemName,
    showsmartName,
    swapFileNameDisplay,
    shouldShowField,
    showAnalysisStatus,
    formatFileSize,
    onItemClick,
    onContextMenu,
    onDirectoryChange,
    onFileSelect,
    getSelectedFiles,
    getAllFilesInDirectory,
    selectedFiles,
    itemPath,
    isPathEqual,
    tags,
    columnWidths,
    totalWidth,
    selectionEnabled,
    pageId,
    viewMode,
    onFileDoubleClick,
    workspaceDirectoryPath,
    searchListRowHeight,
    searchKeyword,
    searchTokens,
    isFreeTier
  } = props

  const rowHighlightTokens =
    searchTokens && searchTokens.length > 0
      ? searchTokens
      : searchKeyword && searchKeyword.trim()
        ? [searchKeyword.trim()]
        : undefined

  const selectedFilesRef = useRef(selectedFiles)
  useLayoutEffect(() => {
    selectedFilesRef.current = selectedFiles
  }, [selectedFiles])

  /** 获取最新的 selectedFiles，优先使用 getSelectedFiles 函数避免 stale ref */
  const getLatestSelectedFiles = () => {
    if (typeof getSelectedFiles === 'function') return getSelectedFiles()
    return selectedFilesRef.current || []
  }

  const handleToggleCheckbox = (checked: boolean) => {
    if (!item.path) return
    const currentSelected = getLatestSelectedFiles()
    if (isDirectory) {
      const allChildItems =
        typeof getAllFilesInDirectory === 'function' ? getAllFilesInDirectory(item.path) : []
      const itemsToToggle = [item, ...allChildItems]

      if (checked) {
        const newSelected = [...currentSelected]
        itemsToToggle.forEach(newItem => {
          if (!newSelected.some(f => isPathEqual(f.path, newItem.path))) {
            newSelected.push(newItem)
          }
        })
        onFileSelect(newSelected, true)
      } else {
        const pathsToRemove = itemsToToggle.map(i => i.path || '')
        const newSelected = currentSelected.filter((f: any) => {
          return f?.path && !pathsToRemove.some(p => isPathEqual(p, f.path))
        })
        onFileSelect(newSelected, true)
      }
    } else {
      const newSelected = checked
        ? [...currentSelected, item]
        : currentSelected.filter((f: any) => {
            return f?.path && !isPathEqual(f.path, itemPath)
          })
      onFileSelect(newSelected, true)
    }
  }

  const { status: queueStatus, error: queueError } = useFileQueueState(
    isDirectory ? '' : itemPath,
    !isDirectory && !!fileItem?.isAnalyzed
  )

  const isLost = (item && item.status === 0) || (fileItem && fileItem.status === 0)
  const isUnit = !isLost && checkIsUnit(item, fileItem)
  const unitType = isUnit ? item?.unitType || fileItem?.unitType : undefined
  const unitLabel = getUnitTypeLabel(unitType)
  const unitReason = item?.unitReason || fileItem?.unitReason || ''
  const unitConfidence = item?.unitConfidence || fileItem?.unitConfidence
  const unitTheme = isUnit ? getUnitTheme(unitType) : undefined
  const unitTooltip = isUnit ? getUnitTooltip(unitLabel, unitReason, unitConfidence) : ''

  const isRowEffectiveSelected = Boolean(isSelected || isActive)

  // 搜索列表模式：以专属搜索卡片渲染（含匹配徽章、路径、富正文摘要与“立即分析”插队）
  if (viewMode === 'search-list' && !isDirectory && fileItem) {
    /** 搜索卡片双击：优先外部 onFileDoubleClick，否则复用预览/系统打开逻辑 */
    const handleSearchCardDoubleClick = () => {
      if (onFileDoubleClick) {
        onFileDoubleClick(fileItem)
        return
      }
      if (!fileItem.path) return
      const ext =
        fileItem.extension ||
        getExtFromSmartName(fileItem.smartName || fileItem.name || '') ||
        fileItem.path.split('.').pop() ||
        ''
      const routeType = getPreviewRouteType(ext)
      if (routeType !== 'unsupported') {
        const splitState = usePreviewOverlayStore.getState()
        const effectivePageId = pageId || splitState.activePageId || PAGE_IDS.REAL_DIRECTORY
        const targetCurrentTime = (fileItem as any).currentTime ?? fileItem.matchedChunk?.startSec
        const targetHighlightRange =
          (fileItem as any).highlightRange ??
          (fileItem.matchedChunk
            ? [fileItem.matchedChunk.startSec, fileItem.matchedChunk.endSec]
            : undefined)
        splitState.openPreview(
          fileItem.path,
          fileItem.smartName || fileItem.name || '',
          ext,
          effectivePageId,
          {
            currentTime: targetCurrentTime,
            highlightRange: targetHighlightRange
          }
        )
      } else {
        window.electronAPI!.utils.openFileWithDefaultApp(fileItem.path).catch((error: Error) => {
          logger.error(LogCategory.RENDERER, '打开文件失败:', error)
          const message =
            error?.message?.replace(/^Error invoking remote method.*?: Error: /, '') ||
            String(error)
          toast.error(t('打开文件失败: {message}', { message }))
        })
      }
    }

    /** 搜索卡片单击：同步触发 onItemClick；若分栏处于开启状态 (split) 且支持预览则同步联动预览 */
    const handleSearchCardClick = (i: number, e: React.MouseEvent) => {
      onItemClick(i, e)
      if (!fileItem.path) return

      const splitState = usePreviewOverlayStore.getState()
      const effectivePageId = pageId || splitState.activePageId || PAGE_IDS.REAL_DIRECTORY
      const pageMode = splitState.pageStates[effectivePageId]?.mode ?? 'split'
      if (pageMode !== 'split') {
        return
      }

      const ext =
        fileItem.extension ||
        getExtFromSmartName(fileItem.smartName || fileItem.name || '') ||
        fileItem.path.split('.').pop() ||
        ''
      const routeType = getPreviewRouteType(ext)
      if (routeType !== 'unsupported') {
        const targetCurrentTime = (fileItem as any).currentTime ?? fileItem.matchedChunk?.startSec
        const targetHighlightRange =
          (fileItem as any).highlightRange ??
          (fileItem.matchedChunk
            ? [fileItem.matchedChunk.startSec, fileItem.matchedChunk.endSec]
            : undefined)
        splitState.openPreview(
          fileItem.path,
          fileItem.smartName || fileItem.name || '',
          ext,
          effectivePageId,
          {
            currentTime: targetCurrentTime,
            highlightRange: targetHighlightRange
          }
        )
      }
    }

    return (
      <div className="w-full h-full overflow-hidden" data-path={fileItem.path}>
        <SearchListCardPure
          item={fileItem}
          safeItemName={safeItemName}
          formatFileSize={formatFileSize}
          onItemClick={handleSearchCardClick}
          onContextMenu={onContextMenu}
          onDoubleClick={handleSearchCardDoubleClick}
          isSelected={isSelected}
          isActive={Boolean(isActive)}
          index={index}
          pageId={pageId}
          searchKeyword={searchKeyword ?? ''}
          searchTokens={searchTokens ?? []}
          isFreeTier={isFreeTier ?? true}
          workspaceDirectoryPath={workspaceDirectoryPath}
          cardHeight={searchListRowHeight}
          swapFileNameDisplay={swapFileNameDisplay}
          onFileDragStart={e =>
            handleNativeFileDragStart(e, fileItem, getLatestSelectedFiles(), isPathEqual)
          }
        />
      </div>
    )
  }

  const rowClass = cn(
    'flex items-center border-b border-border/30 file-row h-full select-none',
    isLost
      ? 'bg-red-500/10 dark:bg-red-950/30 hover:bg-red-500/20'
      : isUnit && unitTheme
        ? `${unitTheme.bg} ${unitTheme.darkBg} hover:bg-white/80 dark:hover:bg-gray-900/30`
        : !isRowEffectiveSelected && 'hover:bg-secondary',
    isRowEffectiveSelected && 'selected active bg-primary/20 dark:bg-primary/30'
  )

  const listFontSize = props.listFontSize || 14

  return (
    <div
      className={rowClass}
      data-index={index}
      style={{ width: totalWidth, fontSize: `${listFontSize}px` }}
      onClick={e => {
        const target = e.target as HTMLElement
        // If clicking the checkbox cell, do not trigger row click selection
        if (!target.closest('.checkbox-cell')) {
          onItemClick(index, e)
          // 分栏模式下，单击可预览文件则切换预览，不可预览则回到提示页
          const splitState = usePreviewOverlayStore.getState()
          const pageMode = pageId ? (splitState.pageStates[pageId]?.mode ?? 'split') : undefined
          if (pageMode === 'split' && fileItem) {
            const ext =
              fileItem.extension ||
              getExtFromSmartName(fileItem.smartName || item.name) ||
              item.path.split('.').pop() ||
              ''
            const routeType = getPreviewRouteType(ext)
            if (routeType !== 'unsupported') {
              splitState.openPreview(item.path, fileItem.smartName || item.name, ext, pageId, {
                currentTime: fileItem.matchedChunk?.startSec,
                highlightRange: fileItem.matchedChunk
                  ? [fileItem.matchedChunk.startSec, fileItem.matchedChunk.endSec]
                  : undefined
              })
            } else {
              logger.debug(
                LogCategory.RENDERER,
                `[VirtualRowRenderer] 文件类型不支持预览，触发 clearPreview`,
                { path: item.path, ext }
              )
              splitState.clearPreview(pageId)
            }
          }
        }
      }}
      onContextMenu={e => onContextMenu(e, item)}
      onDoubleClick={() => {
        if (!item.path) return
        if (isDirectory) {
          onDirectoryChange(item.path)
        } else if (fileItem) {
          // 使用统一的预览路由判断，与 RowRenderer 保持一致
          const ext =
            fileItem.extension ||
            getExtFromSmartName(fileItem.smartName || fileItem.name || '') ||
            fileItem.path.split('.').pop() ||
            ''
          const routeType = getPreviewRouteType(ext)
          if (routeType !== 'unsupported') {
            usePreviewOverlayStore
              .getState()
              .openPreview(fileItem.path, fileItem.smartName || fileItem.name || '', ext, pageId, {
                currentTime: fileItem.matchedChunk?.startSec,
                highlightRange: fileItem.matchedChunk
                  ? [fileItem.matchedChunk.startSec, fileItem.matchedChunk.endSec]
                  : undefined
              })
          } else {
            window.electronAPI!.utils.openFileWithDefaultApp(item.path).catch((error: Error) => {
              logger.error(LogCategory.RENDERER, '打开文件失败:', error)
              const message =
                error?.message?.replace(/^Error invoking remote method.*?: Error: /, '') ||
                String(error)
              toast.error(t('打开文件失败: {message}', { message }))
            })
          }
        }
      }}
    >
      {selectionEnabled !== false && (
        <div
          className="checkbox-cell flex-shrink-0 flex justify-center p-2 border-r border-border/30 h-full items-center cursor-pointer hover:bg-black/5 dark:hover:bg-white/5"
          style={{ width: columnWidths.checkbox }}
          onClick={e => {
            e.stopPropagation()
            handleToggleCheckbox(!isRowEffectiveSelected)
          }}
        >
          <Checkbox
            checked={isRowEffectiveSelected}
            onCheckedChange={checked => handleToggleCheckbox(checked as boolean)}
            onClick={e => e.stopPropagation()}
          />
        </div>
      )}

      {(() => {
        const isSwapped = swapFileNameDisplay
        const primaryName = !fileItem
          ? safeItemName
          : isSwapped
            ? safeItemName
            : fileItem.smartName || safeItemName
        const hasDiffSmartName =
          Boolean(fileItem?.smartName) && fileItem?.smartName !== safeItemName
        const secondaryName = hasDiffSmartName
          ? isSwapped
            ? fileItem?.smartName || ''
            : safeItemName
          : ''
        const nameTooltip = secondaryName ? `${primaryName}\n${secondaryName}` : primaryName
        const combinedTitle = fileItem?.description
          ? `${nameTooltip}\n\n${fileItem.description}`
          : nameTooltip

        return (
          <div
            className="flex-shrink-0 flex items-center p-2 truncate border-r border-border/30 h-full"
            title={combinedTitle}
            style={{ width: columnWidths.name }}
            data-drag-handle={!isDirectory && isRowEffectiveSelected ? 'file' : undefined}
            draggable={!isDirectory && isRowEffectiveSelected}
            onDragStart={e => {
              if (isDirectory || !isRowEffectiveSelected) return
              handleNativeFileDragStart(e, item, getLatestSelectedFiles(), isPathEqual)
            }}
          >
            {isDirectory ? (
              <span
                className={cn(
                  'material-icons mr-2 text-xl flex-shrink-0',
                  isUnit && unitTheme
                    ? `${unitTheme.color} ${unitTheme.darkColor}`
                    : 'text-amber-500'
                )}
              >
                {isUnit && unitTheme ? unitTheme.icon : 'folder'}
              </span>
            ) : (
              <FileRowThumbnail
                fileItem={fileItem}
                workspaceDirectoryPath={workspaceDirectoryPath}
              />
            )}
            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-1.5">
                <span
                  className="font-medium truncate text-primary cursor-pointer transition-colors"
                  title={nameTooltip}
                >
                  <HighlightTextPure
                    text={primaryName}
                    tokens={rowHighlightTokens}
                    title={nameTooltip}
                  />
                </span>
                {isLost && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold text-red-600 dark:text-red-400 bg-red-100 dark:bg-red-950/80 px-1.5 py-0.5 rounded border border-red-300 dark:border-red-800 shrink-0">
                    {t('已丢失')}
                  </span>
                )}
                {isUnit && unitTheme && (
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 text-[10px] font-semibold',
                      unitTheme.color,
                      unitTheme.darkColor,
                      'bg-white/90 dark:bg-gray-900/90',
                      'px-1.5 py-0.5 rounded-md',
                      'border shadow-sm backdrop-blur-sm shrink-0',
                      unitTheme.border,
                      unitTheme.darkBorder
                    )}
                    title={unitTooltip}
                  >
                    <span className="material-icons text-[12px]">{unitTheme.icon}</span>
                    {unitLabel}
                  </span>
                )}
              </div>
              {secondaryName ? (
                <span
                  className="text-xs text-gray-400 truncate"
                  title={
                    fileItem?.relativePathPrefix
                      ? window.electronAPI?.utils?.normalizePath(
                          `${fileItem.relativePathPrefix}/${secondaryName}`
                        )
                      : secondaryName
                  }
                >
                  <HighlightTextPure
                    text={
                      fileItem?.relativePathPrefix
                        ? window.electronAPI?.utils?.normalizePath(
                            `${fileItem.relativePathPrefix}/${secondaryName}`
                          )
                        : secondaryName
                    }
                    tokens={rowHighlightTokens}
                    title={
                      fileItem?.relativePathPrefix
                        ? window.electronAPI?.utils?.normalizePath(
                            `${fileItem.relativePathPrefix}/${secondaryName}`
                          )
                        : secondaryName
                    }
                  />
                </span>
              ) : null}
            </div>
          </div>
        )
      })()}

      {typeof shouldShowField === 'function' && shouldShowField('qualityScore') && (
        <div
          className="flex-shrink-0 p-2 border-r border-border/30 h-full flex items-center"
          style={{ width: columnWidths.qualityScore }}
        >
          {fileItem?.qualityScore ? (
            <div className="flex text-primary">
              {getQualityScoreStars(fileItem.qualityScore).stars.map((s, i) => (
                <span key={i}>{s === 'star' ? '★' : '☆'}</span>
              ))}
            </div>
          ) : (
            <span className="text-muted-foreground dark:text-muted-foreground">-</span>
          )}
        </div>
      )}

      {typeof shouldShowField === 'function' && shouldShowField('description') && (
        <div
          className="flex-shrink-0 p-2 truncate text-foreground/70 dark:text-foreground/70 border-r border-border/30 h-full flex items-center"
          title={fileItem?.description || ''}
          style={{ width: columnWidths.description }}
        >
          {fileItem?.description || (
            <span className="text-muted-foreground dark:text-muted-foreground">-</span>
          )}
        </div>
      )}

      {typeof shouldShowField === 'function' && shouldShowField('tags') && (
        <div
          className="flex-shrink-0 p-2 truncate border-r border-border/30 h-full flex items-center"
          style={{ width: columnWidths.tags }}
        >
          {tags.length > 0 ? (
            <div className="flex gap-1 overflow-hidden">
              {tags.slice(0, 3).map((tag, i) => (
                <span
                  key={i}
                  className="text-xs bg-primary/10 dark:bg-primary/20 text-primary dark:text-primary px-1.5 py-0.5 rounded"
                >
                  <HighlightTextPure text={tag} tokens={rowHighlightTokens} />
                </span>
              ))}
            </div>
          ) : (
            <span className="text-muted-foreground dark:text-muted-foreground">-</span>
          )}
        </div>
      )}

      {typeof shouldShowField === 'function' && shouldShowField('author') && (
        <div
          className="flex-shrink-0 p-2 truncate text-foreground/80 dark:text-foreground/80 border-r border-border/30 h-full flex items-center"
          style={{ width: columnWidths.author }}
        >
          {fileItem?.author || (
            <span className="text-muted-foreground dark:text-muted-foreground">-</span>
          )}
        </div>
      )}

      {typeof shouldShowField === 'function' && shouldShowField('language') && (
        <div
          className="flex-shrink-0 p-2 truncate text-foreground/80 dark:text-foreground/80 border-r border-border/30 h-full flex items-center"
          style={{ width: columnWidths.language }}
        >
          {fileItem?.language || (
            <span className="text-muted-foreground dark:text-muted-foreground">-</span>
          )}
        </div>
      )}

      {showAnalysisStatus && (
        <div
          className="flex-shrink-0 p-2 border-r border-border/30 h-full flex items-center"
          style={{ width: columnWidths.analysisStatus }}
        >
          {fileItem && renderAnalysisStatus(queueStatus, queueError)}
        </div>
      )}

      {typeof shouldShowField === 'function' && shouldShowField('analyzedAt') && (
        <div
          className="flex-shrink-0 p-2 text-foreground/60 border-r border-border/30 h-full flex items-center"
          style={{ width: columnWidths.analyzedAt }}
        >
          {(() => {
            const date =
              fileItem?.lastAnalyzedAt ||
              fileItem?.analyzedAt ||
              (item as any)?.lastAnalyzedAt ||
              (item as any)?.analyzedAt
            return date ? formatDateTimeShort(date) : '-'
          })()}
        </div>
      )}

      <div
        className="flex-shrink-0 p-2 text-foreground/60 border-r border-border/30 h-full flex items-center"
        style={{ width: columnWidths.modified }}
      >
        {item.modifiedAt ? formatDateTimeShort(item.modifiedAt) : '-'}
      </div>

      <div
        className="flex-shrink-0 p-2 text-foreground/60 truncate border-r border-border/30 h-full flex items-center"
        style={{ width: columnWidths.type }}
      >
        {isDirectory ? t('文件夹') : fileItem?.extension || t('文件')}
      </div>

      <div
        className="flex-shrink-0 p-2 text-foreground/60 text-right pr-4 h-full flex items-center justify-end"
        style={{ width: columnWidths.size }}
      >
        {isDirectory ? '' : formatFileSize(fileItem?.size)}
      </div>
    </div>
  )
}, areEqual)

interface RowRendererProps {
  index: number
  style: React.CSSProperties
  data: any
}

const areVirtualRowPropsEqual = (prevProps: RowRendererProps, nextProps: RowRendererProps) => {
  if (prevProps.index !== nextProps.index) return false

  const prevStyle = prevProps.style || {}
  const nextStyle = nextProps.style || {}
  if (
    prevStyle.top !== nextStyle.top ||
    prevStyle.height !== nextStyle.height ||
    prevStyle.width !== nextStyle.width
  ) {
    return false
  }

  const prevData = prevProps.data
  const nextData = nextProps.data
  if (prevData === nextData) return true
  if (!prevData || !nextData) return false

  const prevItems = prevData.items
  const nextItems = nextData.items
  if (!prevItems || !nextItems) return false

  const prevItem = prevItems[prevProps.index]
  const nextItem = nextItems[nextProps.index]
  if (!prevItem || !nextItem) return prevItem === nextItem

  if (prevItem.name !== nextItem.name) return false
  if (prevItem.modifiedAt !== nextItem.modifiedAt) return false
  if (prevItem.size !== nextItem.size) return false
  if (prevItem.path !== nextItem.path) return false

  const prevFile = 'extension' in prevItem ? prevItem : undefined
  const nextFile = 'extension' in nextItem ? nextItem : undefined

  if (prevFile?.virtualRowKey !== nextFile?.virtualRowKey) return false
  if (prevFile?.chunkRowIndex !== nextFile?.chunkRowIndex) return false
  if (prevFile?.totalChunkRows !== nextFile?.totalChunkRows) return false

  if (prevFile?.smartName !== nextFile?.smartName) return false
  if (prevFile?.description !== nextFile?.description) return false
  // 搜索结果字段：snippet/matchType/similarity/isUnanalyzed 变化时必须重渲染搜索卡片
  if (prevFile?.snippet !== nextFile?.snippet) return false
  if (prevFile?.matchType !== nextFile?.matchType) return false
  if (prevFile?.similarity !== nextFile?.similarity) return false
  if (prevFile?.isUnanalyzed !== nextFile?.isUnanalyzed) return false
  if (prevFile?.multimodalContent !== nextFile?.multimodalContent) return false
  if (prevFile?.thumbnailPath !== nextFile?.thumbnailPath) return false
  if (prevFile?.tags !== nextFile?.tags) return false
  if (prevFile?.fusedTags !== nextFile?.fusedTags) return false
  if (
    prevFile?.matchedChunk?.startSec !== nextFile?.matchedChunk?.startSec ||
    prevFile?.matchedChunk?.endSec !== nextFile?.matchedChunk?.endSec ||
    prevFile?.matchedChunk?.similarity !== nextFile?.matchedChunk?.similarity
  ) {
    return false
  }

  const prevChunks = prevFile?.matchedChunks
  const nextChunks = nextFile?.matchedChunks
  if (prevChunks !== nextChunks) {
    if (!prevChunks || !nextChunks) return false
    if (prevChunks.length !== nextChunks.length) return false
    for (let c = 0; c < prevChunks.length; c++) {
      if (
        prevChunks[c].startSec !== nextChunks[c].startSec ||
        prevChunks[c].endSec !== nextChunks[c].endSec ||
        prevChunks[c].similarity !== nextChunks[c].similarity
      ) {
        return false
      }
    }
  }

  // activeItem 比对：若引用一致则直接跳过路径比对
  if (prevData.activeItem !== nextData.activeItem) {
    const isPathEqualFn = prevData.isPathEqual || window.electronAPI?.utils?.isPathEqual
    const prevIsActive = !!(
      prevData.activeItem?.path && isPathEqualFn?.(prevItem.path, prevData.activeItem.path)
    )
    const nextIsActive = !!(
      nextData.activeItem?.path && isPathEqualFn?.(nextItem.path, nextData.activeItem.path)
    )
    if (prevIsActive !== nextIsActive) return false
  }

  // selectedPathsSet 比对：只在当前 itemPath 的选中状态发生改变时才失效（键为归一化路径）
  if (prevData.selectedPathsSet !== nextData.selectedPathsSet) {
    const prevKey = prevItem.path
      ? (prevData.normalizeForCache?.(prevItem.path) ?? prevItem.path)
      : ''
    const nextKey = nextItem.path
      ? (nextData.normalizeForCache?.(nextItem.path) ?? nextItem.path)
      : ''
    const prevIsSelected = prevData.selectedPathsSet?.has(prevKey) ?? false
    const nextIsSelected = nextData.selectedPathsSet?.has(nextKey) ?? false
    if (prevIsSelected !== nextIsSelected) return false
  }

  if (prevData.workspaceDirectoryPath !== nextData.workspaceDirectoryPath) return false
  if (prevData.refreshKey !== nextData.refreshKey) return false
  if (prevData.viewMode !== nextData.viewMode) return false
  if (prevData.showsmartName !== nextData.showsmartName) return false
  if (prevData.swapFileNameDisplay !== nextData.swapFileNameDisplay) return false
  if (prevData.totalWidth !== nextData.totalWidth) return false
  if (prevData.listRowHeight !== nextData.listRowHeight) return false
  if (prevData.searchListRowHeight !== nextData.searchListRowHeight) return false
  if (prevData.listFontSize !== nextData.listFontSize) return false
  if (prevData.selectionEnabled !== nextData.selectionEnabled) return false
  if (prevData.containerWidth !== nextData.containerWidth) return false
  if (prevData.searchKeyword !== nextData.searchKeyword) return false
  if (prevData.searchTokens !== nextData.searchTokens) return false
  if (prevData.isFreeTier !== nextData.isFreeTier) return false

  if (prevData.columnWidths !== nextData.columnWidths) {
    const prevWidths = prevData.columnWidths || {}
    const nextWidths = nextData.columnWidths || {}
    const keys = Object.keys(prevWidths)
    if (keys.length !== Object.keys(nextWidths).length) return false
    for (const k of keys) {
      if (prevWidths[k] !== nextWidths[k]) return false
    }
  }

  return true
}

export const VirtualRowRenderer = React.memo(({ index, style, data }: RowRendererProps) => {
  const {
    items,
    selectedFiles,
    activeItem,
    onFileSelect,
    getSelectedFiles,
    onDirectoryChange,
    showsmartName,
    swapFileNameDisplay: swapFileNameDisplayRaw,
    shouldShowField,
    showAnalysisStatus,
    getAllFilesInDirectory,
    onContextMenu,
    formatFileSize,
    onItemClick,
    columnWidths,
    totalWidth,
    selectionEnabled,
    pageId,
    viewMode,
    onFileDoubleClick,
    workspaceDirectoryPath
  } = data
  const swapFileNameDisplay = swapFileNameDisplayRaw ?? false

  const item = items && items.length > index ? items[index] : null
  const itemPath = item?.path ?? ''
  // 拖拽框选高亮：通过 selector 订阅 store，仅当本行进入/退出框选时才重渲染
  const isDragSelected = useDragSelectStore(s => s.dragSelectionPaths.has(itemPath))
  if (!item) return <div style={style} />

  const { isPathEqual } = window.electronAPI!.utils

  // selectedPathsSet 使用归一化路径作为键，查找前需对 itemPath 做同样归一化
  const normalizedItemPath = itemPath ? (data.normalizeForCache?.(itemPath) ?? itemPath) : ''
  const isSelected =
    (normalizedItemPath ? (data.selectedPathsSet?.has(normalizedItemPath) ?? false) : false) ||
    isDragSelected

  const isActive = activeItem?.path && isPathEqual(itemPath, activeItem.path)
  const isDirectory = item && 'isDirectory' in item && item.isDirectory
  const fileItem = !isDirectory ? (item as FileType) : null
  const tags = fileItem?.tags || []
  const safeItemName = item.name || t('未知文件')
  const isSearchList = data.viewMode === 'search-list'
  const effectiveWidth = isSearchList ? '100%' : totalWidth

  return (
    <div
      style={{
        ...style,
        width: effectiveWidth,
        maxWidth: isSearchList ? '100%' : undefined,
        overflow: isSearchList ? 'hidden' : undefined
      }}
    >
      <VirtualRowRendererInner
        item={item}
        index={index}
        isSelected={isSelected}
        isActive={isActive}
        isDirectory={isDirectory}
        fileItem={fileItem}
        safeItemName={safeItemName}
        showsmartName={showsmartName}
        swapFileNameDisplay={swapFileNameDisplay}
        shouldShowField={shouldShowField}
        showAnalysisStatus={showAnalysisStatus}
        formatFileSize={formatFileSize}
        onItemClick={onItemClick}
        onContextMenu={onContextMenu}
        onDirectoryChange={onDirectoryChange}
        onFileSelect={onFileSelect}
        getSelectedFiles={getSelectedFiles}
        getAllFilesInDirectory={getAllFilesInDirectory}
        selectedFiles={selectedFiles}
        itemPath={itemPath}
        isPathEqual={isPathEqual}
        tags={tags}
        columnWidths={columnWidths}
        totalWidth={isSearchList ? data.containerWidth || totalWidth : totalWidth}
        selectionEnabled={selectionEnabled}
        pageId={pageId}
        gridCardWidth={data.gridCardWidth}
        listFontSize={data.listFontSize}
        // search-list 模式必须透传给 Inner，否则 SearchListCard 分支永不触发
        viewMode={data.viewMode}
        onFileDoubleClick={onFileDoubleClick}
        containerWidth={data.containerWidth}
        workspaceDirectoryPath={workspaceDirectoryPath}
        searchListRowHeight={data.searchListRowHeight}
        searchKeyword={data.searchKeyword}
        searchTokens={data.searchTokens}
        isFreeTier={data.isFreeTier}
      />
    </div>
  )
}, areVirtualRowPropsEqual)

VirtualRowRenderer.displayName = 'VirtualRowRenderer'
VirtualRowRendererInner.displayName = 'VirtualRowRendererInner'
