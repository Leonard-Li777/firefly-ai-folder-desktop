import { useCallback } from 'react'
import { LogCategory, logger } from '@firefly/shared'
import { t } from '@app/languages'
import { toast } from '../../../common/Toast'
import { PageId, PAGE_IDS } from '../../../../constants/page-ids'
import { getPreviewRouteType, resolvePreviewExtension } from '../../../../lib/preview-utils'
import { usePreviewOverlayStore } from '../../../../stores/preview-overlay-store'
import { FileType } from '../types'
import {
  UnitTypeTheme,
  checkIsUnit,
  getUnitTheme,
  getUnitTooltip,
  getUnitTypeLabel
} from '../utils'

export interface FileItemBadgeMeta {
  isLost: boolean
  isUnit: boolean
  unitType?: string
  unitLabel: string
  unitReason: string
  unitConfidence?: number
  unitTheme?: UnitTypeTheme
  unitTooltip: string
}

/**
 * 统一装配文件项的丢失态与最小单元徽标元信息（供 VirtualRowRenderer / GridCell / SearchListCard 共用）
 */
export function resolveFileItemMeta(item: any, fileItem?: FileType | null): FileItemBadgeMeta {
  const isLost = Boolean((item && item.status === 0) || (fileItem && fileItem.status === 0))
  const isUnit = !isLost && checkIsUnit(item, fileItem)
  const unitType = isUnit ? item?.unitType || fileItem?.unitType : undefined
  const unitLabel = getUnitTypeLabel(unitType)
  const unitReason = item?.unitReason || fileItem?.unitReason || ''
  const unitConfidence = item?.unitConfidence || fileItem?.unitConfidence
  const unitTheme = isUnit ? getUnitTheme(unitType) : undefined
  const unitTooltip = isUnit ? getUnitTooltip(unitLabel, unitReason, unitConfidence) : ''

  return {
    isLost,
    isUnit,
    unitType,
    unitLabel,
    unitReason,
    unitConfidence,
    unitTheme,
    unitTooltip
  }
}

/**
 * 提取文件预览扩展名与媒体切片跳转参数
 */
export function resolveFilePreviewTarget(fileItem: FileType) {
  const displayName = fileItem.smartName || fileItem.name || ''
  const ext = resolvePreviewExtension({
    filePath: fileItem.path,
    extension: fileItem.extension,
    fileName: displayName
  })
  const routeType = getPreviewRouteType(ext)
  const currentTime = (fileItem as any)?.currentTime ?? fileItem.matchedChunk?.startSec
  const highlightRange: [number, number] | undefined =
    (fileItem as any)?.highlightRange ??
    (fileItem.matchedChunk
      ? [fileItem.matchedChunk.startSec, fileItem.matchedChunk.endSec]
      : undefined)

  return {
    displayName,
    ext,
    routeType,
    currentTime,
    highlightRange
  }
}

/**
 * 使用系统默认应用打开外部文件，统一上报错误日志与大白话提示
 */
export async function openFileExternally(filePath: string): Promise<void> {
  if (!filePath) return
  try {
    if (window.electronAPI?.utils?.openFileWithDefaultApp) {
      await window.electronAPI.utils.openFileWithDefaultApp(filePath)
    }
  } catch (error: any) {
    logger.error(LogCategory.RENDERER, '打开文件失败:', error)
    const message =
      error?.message?.replace(/^Error invoking remote method.*?: Error: /, '') || String(error)
    toast.error(t('打开文件失败: {message}', { message }))
  }
}

export interface UseFileItemActionsParams {
  item: any
  fileItem: FileType | null
  isDirectory: boolean
  itemPath: string
  pageId?: PageId
  onDirectoryChange?: (path: string) => void
  onFileSelect?: (files: any[], isFromCheckbox: boolean) => void
  onFileDoubleClick?: (file: FileType) => void
  getLatestSelectedFiles?: () => any[]
  getAllFilesInDirectory?: (path: string) => any[]
  isPathEqual?: (p1: string, p2: string) => boolean
  /** 仅当预览面板处于这些模式时单击才联动预览，默认 ['split'] */
  singleClickPreviewModes?: readonly ('split' | 'fullscreen')[]
  /** 单击不支持预览的文件时是否清理当前预览，默认 true */
  clearPreviewOnUnsupported?: boolean
  /** 日志标签，便于定位触发视图 */
  logTag?: string
}

/**
 * 跨视图文件项交互收敛 Hook：
 * 统一收敛 VirtualRowRenderer、GridCell、SearchListCard 的预览路由判定、外部打开、
 * 勾选切换与最小单元徽标装配逻辑，防止多视图交互漂移。
 */
export function useFileItemActions({
  item,
  fileItem,
  isDirectory,
  itemPath,
  pageId,
  onDirectoryChange,
  onFileSelect,
  onFileDoubleClick,
  getLatestSelectedFiles,
  getAllFilesInDirectory,
  isPathEqual,
  singleClickPreviewModes = ['split'],
  clearPreviewOnUnsupported = true,
  logTag = 'FileItem'
}: UseFileItemActionsParams) {
  const meta = resolveFileItemMeta(item, fileItem)

  const handleToggleCheckbox = useCallback(
    (checked: boolean) => {
      if (!item?.path || !onFileSelect || !isPathEqual) return
      const currentSelected = getLatestSelectedFiles ? getLatestSelectedFiles() : []
      if (isDirectory) {
        const allChildItems =
          typeof getAllFilesInDirectory === 'function' ? getAllFilesInDirectory(item.path) : []
        const itemsToToggle = [item, ...allChildItems]
        if (checked) {
          const newSelected = [...currentSelected]
          itemsToToggle.forEach(newItem => {
            if (!newSelected.some(f => f?.path && isPathEqual(f.path, newItem.path))) {
              newSelected.push(newItem)
            }
          })
          onFileSelect(newSelected, true)
        } else {
          const pathsToRemove = itemsToToggle.map(i => i.path || '')
          const newSelected = currentSelected.filter(
            (f: any) => f?.path && !pathsToRemove.some(p => isPathEqual(p, f.path))
          )
          onFileSelect(newSelected, true)
        }
      } else {
        const newSelected = checked
          ? [...currentSelected, item]
          : currentSelected.filter((f: any) => f?.path && !isPathEqual(f.path, itemPath))
        onFileSelect(newSelected, true)
      }
    },
    [
      item,
      isDirectory,
      itemPath,
      onFileSelect,
      getLatestSelectedFiles,
      getAllFilesInDirectory,
      isPathEqual
    ]
  )

  const handleSingleClickPreview = useCallback(
    (options?: { fallbackToActivePageId?: boolean }) => {
      if (!fileItem?.path) return
      const splitState = usePreviewOverlayStore.getState()
      const effectivePageId = options?.fallbackToActivePageId
        ? pageId || splitState.activePageId || PAGE_IDS.REAL_DIRECTORY
        : pageId
      const pageMode = effectivePageId
        ? (splitState.pageStates[effectivePageId]?.mode ?? 'split')
        : undefined
      if (!pageMode || pageMode === 'closed') return
      if (!singleClickPreviewModes.includes(pageMode as 'split' | 'fullscreen')) return

      const { displayName, ext, routeType, currentTime, highlightRange } =
        resolveFilePreviewTarget(fileItem)
      if (routeType !== 'unsupported') {
        splitState.openPreview(fileItem.path, displayName, ext, effectivePageId, {
          currentTime,
          highlightRange
        })
      } else if (clearPreviewOnUnsupported) {
        logger.debug(LogCategory.RENDERER, `[${logTag}] 文件类型不支持预览，触发 clearPreview`, {
          path: fileItem.path,
          ext
        })
        splitState.clearPreview(effectivePageId)
      }
    },
    [fileItem, pageId, singleClickPreviewModes, clearPreviewOnUnsupported, logTag]
  )

  const handleDoubleClickItem = useCallback(
    async (options?: { fallbackToActivePageId?: boolean }) => {
      if (!item?.path) return
      if (isDirectory) {
        onDirectoryChange?.(item.path)
        return
      }
      if (!fileItem) return
      if (typeof onFileDoubleClick === 'function') {
        onFileDoubleClick(fileItem)
        return
      }

      const { displayName, ext, routeType, currentTime, highlightRange } =
        resolveFilePreviewTarget(fileItem)
      if (routeType !== 'unsupported') {
        const splitState = usePreviewOverlayStore.getState()
        const effectivePageId = options?.fallbackToActivePageId
          ? pageId || splitState.activePageId || PAGE_IDS.REAL_DIRECTORY
          : pageId
        splitState.openPreview(fileItem.path, displayName, ext, effectivePageId, {
          currentTime,
          highlightRange
        })
      } else {
        await openFileExternally(fileItem.path)
      }
    },
    [item, isDirectory, fileItem, pageId, onDirectoryChange, onFileDoubleClick]
  )

  const handlePreviewSeek = useCallback(
    (seekSec: number, startSec: number, endSec: number) => {
      if (!fileItem?.path) return
      ;(fileItem as any).currentTime = seekSec
      ;(fileItem as any).highlightRange = [startSec, endSec]

      const splitState = usePreviewOverlayStore.getState()
      const effectivePageId = pageId || splitState.activePageId || PAGE_IDS.REAL_DIRECTORY
      const { displayName, ext } = resolveFilePreviewTarget(fileItem)
      splitState.openPreview(fileItem.path, displayName, ext, effectivePageId, {
        currentTime: seekSec,
        highlightRange: [startSec, endSec]
      })
    },
    [fileItem, pageId]
  )

  return {
    meta,
    handleToggleCheckbox,
    handleSingleClickPreview,
    handleDoubleClickItem,
    handlePreviewSeek
  }
}
