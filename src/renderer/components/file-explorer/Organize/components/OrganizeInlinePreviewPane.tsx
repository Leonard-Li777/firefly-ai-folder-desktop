import React, { useMemo } from 'react'
import { t } from '@app/languages'
import { MaterialIcon } from '../../../../lib/utils'
import { PAGE_IDS } from '../../../../constants/page-ids'
import { useViewVisible } from '../../../../lib/view-visibility'
import { resolvePreviewExtension } from '../../../../lib/preview-utils'
import { useVirtualDirectoryStore } from '../../../../stores/virtual-directory-store'
import { resolveWorkspaceSwapFileNameDisplay } from '@firefly/shared'
import { PreviewToolbar } from '../../PreviewToolbar'
import { PreviewContent } from '../../PreviewContentLazy'
import { usePreviewContent } from '../../hooks/usePreviewContent'
import { useFileMultimodalContent } from '../../hooks/useFileMultimodalContent'
import { useIsPrivateFile } from '../../hooks/useIsPrivateFile'

/** 从树节点、未归类列表或待整理文件列表中提取统一的物理路径（保持原生分隔符，不做归一化） */
export function resolveOrganizeFilePath(file: any): string {
  if (!file || typeof file !== 'object') return ''
  return String(file.originalPath || file.path || file.filePath || '').trim()
}

/** 判断两个文件对象是否指向同一文件（兼容 tree 节点、未归类文件、待整理文件三种结构，比较层保持原生路径） */
export function isSameOrganizeFile(a: any, b: any): boolean {
  if (!a || !b) return false
  const idA = a.fileId ?? a.id
  const idB = b.fileId ?? b.id
  const sIdA = idA != null ? String(idA).trim() : ''
  const sIdB = idB != null ? String(idB).trim() : ''
  if (sIdA !== '' && sIdB !== '' && sIdA === sIdB) {
    return true
  }
  const pathA = resolveOrganizeFilePath(a)
  const pathB = resolveOrganizeFilePath(b)
  if (pathA && pathB && pathA === pathB) {
    return true
  }
  return false
}

/** 结合候选文件列表兜底补全缺失的物理路径与文件名 */
function resolveOrganizePreviewTarget(
  file: any,
  fallbackFiles: any[] | undefined,
  swapFileNameDisplay: boolean
): { filePath: string; fileName: string; extension: string } | null {
  if (!file) return null

  let resolvedPath = resolveOrganizeFilePath(file)
  let fallbackMatch: any = null

  if (!resolvedPath && Array.isArray(fallbackFiles) && fallbackFiles.length > 0) {
    const rawTargetId = file.fileId ?? file.id
    const targetId = rawTargetId != null ? String(rawTargetId).trim() : ''
    if (targetId !== '') {
      fallbackMatch = fallbackFiles.find(item => {
        if (!item) return false
        const itemId = item.fileId ?? item.id
        return itemId != null && String(itemId).trim() === targetId
      })
    }
    if (!fallbackMatch) {
      const targetName = file._rawName || file.name || file._rawSmartName || file.smartName
      if (targetName) {
        // 仅在候选列表中同名文件唯一时兜底，避免跨目录同名文件（如 README.md）误命中
        const nameMatches = fallbackFiles.filter(
          item => item && (item.name === targetName || item.smartName === targetName)
        )
        if (nameMatches.length === 1) {
          fallbackMatch = nameMatches[0]
        }
      }
    }
    if (fallbackMatch) {
      resolvedPath = resolveOrganizeFilePath(fallbackMatch)
    }
  }

  const rawName = file._rawName || file.name || fallbackMatch?.name || ''
  const rawSmartName = file._rawSmartName || file.smartName || fallbackMatch?.smartName || ''
  const fileName = swapFileNameDisplay
    ? rawName || rawSmartName || ''
    : rawSmartName || rawName || ''

  const extension = resolvePreviewExtension({
    filePath: resolvedPath,
    extension: file.extension || fallbackMatch?.extension,
    fileName: rawName || fileName
  })

  return {
    filePath: resolvedPath,
    fileName,
    extension
  }
}

interface ActivePreviewBodyProps {
  filePath: string
  fileName: string
  extension: string
  onClose?: () => void
}

/** 仅在页面可见且存在有效物理路径时挂载，避免空态或 KeepAlive 隐藏时触发预览 IPC 与解码器占用 */
const ActivePreviewBody: React.FC<ActivePreviewBodyProps> = ({
  filePath,
  fileName,
  extension,
  onClose
}) => {
  const { showRawText, setShowRawText, rawTextContent, isTextLoading, isTextCapable, showSwitch } =
    usePreviewContent({
      filePath,
      fileName,
      extension,
      enabled: Boolean(filePath)
    })

  const { multimodalContent } = useFileMultimodalContent(filePath)
  const isPrivate = useIsPrivateFile({ filePath })

  return (
    <div
      data-testid="organize-inline-preview-active"
      className="h-full w-full flex flex-col overflow-hidden bg-[var(--surface-preview)] preview-scrollbar min-w-0 min-h-0"
    >
      <PreviewToolbar
        pageId={PAGE_IDS.ORGANIZE}
        filePath={filePath}
        fileName={fileName}
        showSwitch={showSwitch}
        showRawText={showRawText}
        onToggleRawText={setShowRawText}
        showModeToggle={false}
        textContent={rawTextContent}
        onClose={onClose}
      />
      <div className="flex-1 min-h-0 relative overflow-hidden">
        <PreviewContent
          filePath={filePath}
          fileName={fileName}
          extension={extension}
          showRawText={showRawText}
          rawTextContent={rawTextContent}
          isTextLoading={isTextLoading}
          isTextCapable={isTextCapable}
          multimodalContent={multimodalContent}
          isPrivate={isPrivate}
        />
      </div>
    </div>
  )
}

export interface OrganizeInlinePreviewPaneProps {
  /** 当前选中待预览的文件对象（兼容目录树节点、未归类文件、待整理文件列表项） */
  file: any | null
  /** 兜底文件列表，用于树节点缺失 originalPath 时按 fileId 反查物理路径 */
  fallbackFiles?: any[]
  /** 清空当前预览选中态 */
  onClose?: () => void
  /** 空态提示文案（可选，默认使用整理页通用提示） */
  emptyHint?: string
}

/**
 * 整理页 Done 阶段与智能聚类子模块共用的内嵌文件预览区块：
 * 位于文件目录树下方，配合垂直 SplitPane 支持用户拖拽调整高度。
 */
export const OrganizeInlinePreviewPane: React.FC<OrganizeInlinePreviewPaneProps> = ({
  file,
  fallbackFiles,
  onClose,
  emptyHint
}) => {
  const isViewVisible = useViewVisible()
  // 响应式订阅工作区文件名主次配置，切换配置时实时刷新预览标题
  const currentWorkspaceConfig = useVirtualDirectoryStore(
    s => s.currentWorkspaceDirectory?.workspace_config
  )
  const swapFileNameDisplay = resolveWorkspaceSwapFileNameDisplay(currentWorkspaceConfig)

  const target = useMemo(
    () => resolveOrganizePreviewTarget(file, fallbackFiles, swapFileNameDisplay),
    [file, fallbackFiles, swapFileNameDisplay]
  )

  // KeepAlive 切走时挂起预览内容，避免后台持续占用解码器与磁盘 I/O
  if (!isViewVisible) {
    return (
      <div
        data-testid="organize-inline-preview-suspended"
        className="h-full w-full flex-1 min-w-0 bg-[var(--surface-preview)] border-t border-border/60"
      />
    )
  }

  if (!target) {
    return (
      <div
        data-testid="organize-inline-preview-empty"
        className="h-full w-full flex-1 min-w-0 flex flex-col items-center justify-center bg-[var(--surface-preview)] border-t border-border/60 text-muted-foreground px-4 py-3 text-center select-none overflow-hidden"
      >
        <MaterialIcon icon="visibility" className="text-2xl opacity-30 mb-1.5 shrink-0" />
        <p className="text-xs font-medium text-foreground/80 shrink-0">{t('文件预览')}</p>
        <p className="text-[11px] text-muted-foreground/80 mt-0.5 max-w-md truncate">
          {emptyHint || t('点击目录树、未归类列表或待整理列表中的文件即可在此预览')}
        </p>
      </div>
    )
  }

  if (!target.filePath) {
    return (
      <div
        data-testid="organize-inline-preview-no-path"
        className="h-full w-full flex-1 min-w-0 flex flex-col items-center justify-center bg-[var(--surface-preview)] border-t border-border/60 text-muted-foreground px-4 py-3 text-center select-none relative overflow-hidden"
      >
        {onClose && (
          <button
            type="button"
            data-testid="preview-close-button"
            aria-label={t('关闭预览')}
            title={t('关闭预览')}
            onClick={onClose}
            className="absolute top-2 right-2 p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            <MaterialIcon icon="close" className="text-sm" />
          </button>
        )}
        <MaterialIcon icon="visibility_off" className="text-2xl opacity-30 mb-1.5 shrink-0" />
        <p className="text-xs font-medium text-foreground truncate max-w-full">
          {target.fileName || t('未命名文件')}
        </p>
        <p className="text-[11px] text-muted-foreground/80 mt-0.5">
          {t('暂无法获取该文件的本地路径')}
        </p>
      </div>
    )
  }

  return (
    <div className="h-full w-full flex-1 min-w-0 border-t border-border/60 overflow-hidden min-h-0">
      <ActivePreviewBody
        key={target.filePath}
        filePath={target.filePath}
        fileName={target.fileName}
        extension={target.extension}
        onClose={onClose}
      />
    </div>
  )
}
