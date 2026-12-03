import React from 'react'
import { t } from '@app/languages'
import { toast } from '../../../common/Toast'
import { FileType } from '../types'
import { DirectoryItem } from '@firefly/types'

/**
 * 统一处理文件原生拖出（HTML5 dragstart → Electron startDrag 同步调用）。
 * - 若当前项在多选集合中，拖出整个选中集合（排除目录）；否则仅拖出当前项。
 * - 自动过滤物理已丢失文件（status === 0）；若无任何有效物理文件则 toast 提示并拦截 IPC。
 */
export function handleNativeFileDragStart(
  e: React.DragEvent,
  item: FileType | DirectoryItem,
  selectedFiles: (FileType | DirectoryItem)[],
  isPathEqual: (p1: string, p2: string) => boolean
): boolean {
  const isItemDirectory = 'isDirectory' in item && Boolean(item.isDirectory)
  if (isItemDirectory || !item.path) {
    e.preventDefault()
    return false
  }

  const isInSelection = selectedFiles.some(f => f?.path && isPathEqual(f.path, item.path))
  const candidates = isInSelection ? selectedFiles : [item]

  const fileCandidates = candidates.filter(f => f?.path && !('isDirectory' in f && f.isDirectory))
  const validPaths = fileCandidates
    .filter(f => (f as FileType).status !== 0)
    .map(f => f.path)
    .filter(Boolean)

  e.preventDefault()
  e.stopPropagation()

  if (validPaths.length === 0) {
    toast.warning(t('原文件已在磁盘上丢失，无法拖出'))
    return false
  }

  window.electronAPI?.utils?.startNativeDrag?.(validPaths)
  return true
}
