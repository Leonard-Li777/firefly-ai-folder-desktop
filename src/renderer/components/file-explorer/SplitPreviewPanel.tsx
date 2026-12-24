import React, { useEffect } from 'react'
import { t } from '@app/languages'
import { MaterialIcon } from '../../lib/utils'
import { usePreviewOverlayStore } from '../../stores/preview-overlay-store'
import { PreviewToolbar } from './PreviewToolbar'
import { PreviewContent } from './PreviewContentLazy'
import { usePreviewContent } from './hooks/usePreviewContent'
import { useFileMultimodalContent } from './hooks/useFileMultimodalContent'
import { useIsPrivateFile } from './hooks/useIsPrivateFile'
import { SupportedFormats } from '../common/SupportedFormats'
import { PAGE_IDS, PageId } from '../../constants/page-ids'
import { useViewVisible } from '../../lib/view-visibility'
import { useSearchStore } from '../../stores/search-store'
import { openFileExternally } from './utils/open-file-externally'

export interface UnsupportedPreviewHint {
  filePath: string
  fileName: string
  extension: string
}

interface SplitPreviewPanelProps {
  /** 页面标识，用于隔离预览状态 */
  pageId: PageId
  /** 当前选中的不可预览文件提示（零 Session / 零 IPC 轻量切换反馈） */
  unsupportedFile?: UnsupportedPreviewHint | null
  /** 关闭预览面板回调（可选，优先于 closePreview） */
  onClose?: () => void
}

/**
 * 分栏预览面板
 * 在分栏模式下，右侧显示文件预览内容。
 * 每个页面通过 pageStates[pageId] 独立保存预览文件信息，切换页面不会导致其他页面的预览丢失。
 */
export const SplitPreviewPanel: React.FC<SplitPreviewPanelProps> = ({
  pageId,
  unsupportedFile = null,
  onClose
}) => {
  const fileName = usePreviewOverlayStore(s => s.fileName)
  const extension = usePreviewOverlayStore(s => s.extension)
  const currentTime = usePreviewOverlayStore(s => s.currentTime)
  const highlightRange = usePreviewOverlayStore(s => s.highlightRange)
  const activePageId = usePreviewOverlayStore(s => s.activePageId)
  const closePreview = usePreviewOverlayStore(s => s.closePreview)
  const isFullscreenOpen = usePreviewOverlayStore(s => s.isOpen)
  // 直接响应式订阅当前页状态，避免仅订阅稳定函数引用导致非活跃页 clearPreview 时不触发重渲染
  const pageState = usePreviewOverlayStore(s => s.pageStates[pageId])
  const pageMode = pageState?.mode ?? 'split'

  const isActive = activePageId === pageId

  // 从页面独立状态中读取文件信息，各页面互不干扰，切换页面不会导致非激活页面丢失预览
  const previewFilePath = pageState?.filePath || ''
  const previewFileName = pageState?.fileName || (isActive ? fileName : '')
  const previewExtension = pageState?.extension || (isActive ? extension : '')
  const previewCurrentTime = pageState?.currentTime ?? (isActive ? currentTime : undefined)
  const previewHighlightRange = pageState?.highlightRange ?? (isActive ? highlightRange : undefined)

  const isViewVisible = useViewVisible()
  const isSearchOverlayActive = useSearchStore(s => Boolean(s.globalSearchKeyword.trim()))
  const isOccludedBySearchOverlay = pageId !== PAGE_IDS.SEARCH_OVERLAY && isSearchOverlayActive
  const isPanelActive =
    isViewVisible && !isOccludedBySearchOverlay && pageMode !== 'fullscreen' && !isFullscreenOpen

  const { showRawText, setShowRawText, rawTextContent, isTextLoading, isTextCapable, showSwitch } =
    usePreviewContent({
      filePath: previewFilePath,
      fileName: previewFileName,
      extension: previewExtension,
      enabled: Boolean(isPanelActive && previewFilePath)
    })

  const { multimodalContent } = useFileMultimodalContent(previewFilePath)
  const isPrivate = useIsPrivateFile({ filePath: previewFilePath })

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closePreview(pageId)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [closePreview, pageId])

  // 隐藏 KeepAlive 视图或全屏覆盖层展开时挂起分栏，避免多个预览宿主并发挂载会话、抢占硬件解码器与磁盘 I/O
  if (!isPanelActive) {
    return <div className="h-full w-full bg-[var(--surface-preview)]" />
  }

  if (!previewFilePath) {
    if (unsupportedFile) {
      return (
        <div
          data-testid="split-preview-unsupported"
          className="h-full flex flex-col items-center justify-start bg-[var(--surface-preview)] text-muted-foreground p-6 overflow-y-auto pt-8 select-none relative"
        >
          {onClose && (
            <button
              type="button"
              data-testid="preview-close-button"
              aria-label={t('关闭预览')}
              title={t('关闭预览')}
              onClick={onClose}
              className="absolute top-3 right-3 p-1.5 min-w-0 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              <MaterialIcon icon="close" className="text-base" />
            </button>
          )}
          <MaterialIcon icon="visibility_off" className="text-5xl mb-3 opacity-20 shrink-0" />
          <p
            data-testid="split-preview-unsupported-filename"
            title={unsupportedFile.fileName}
            className="text-sm font-medium text-foreground mb-1 max-w-full truncate shrink-0"
          >
            {unsupportedFile.fileName}
          </p>
          <p className="text-xs text-muted-foreground mb-1 shrink-0">
            {t('当前文件类型暂不支持预览')}
          </p>
          {unsupportedFile.extension && (
            <p
              data-testid="split-preview-unsupported-extension"
              className="text-xs text-muted-foreground/70 mb-3 shrink-0"
            >
              {t('文件扩展名')}: {unsupportedFile.extension}
            </p>
          )}
          <button
            type="button"
            data-testid="split-preview-open-external"
            onClick={() => openFileExternally(unsupportedFile.filePath)}
            className="mb-5 px-3 py-1.5 min-w-0 rounded-md border border-border bg-background hover:bg-accent text-xs font-medium text-foreground inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
          >
            <MaterialIcon icon="open_in_new" className="text-sm shrink-0" />
            <span className="truncate">{t('使用默认应用打开')}</span>
          </button>
          <SupportedFormats />
        </div>
      )
    }

    return (
      <div className="h-full flex flex-col items-center justify-start bg-[var(--surface-preview)] text-muted-foreground p-6 overflow-y-auto pt-8 select-none relative">
        {onClose && (
          <button
            type="button"
            data-testid="preview-close-button"
            aria-label={t('关闭预览')}
            title={t('关闭预览')}
            onClick={onClose}
            className="absolute top-3 right-3 p-1.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            <MaterialIcon icon="close" className="text-base" />
          </button>
        )}
        <MaterialIcon icon="visibility" className="text-5xl mb-3 opacity-20 shrink-0" />
        <p className="text-sm font-medium mb-1 shrink-0">{t('选择一个文件以预览')}</p>
        <p className="text-xs text-muted-foreground/70 mb-2 shrink-0">
          {t('双击文件或单击文件列表中的项')}
        </p>
        <p className="text-xs text-muted-foreground/70 mb-5 shrink-0">{t('ESC关闭预览')}</p>
        <SupportedFormats />
      </div>
    )
  }

  return (
    <div className="h-full w-full flex flex-col overflow-hidden bg-[var(--surface-preview)] preview-scrollbar min-w-0">
      <PreviewToolbar
        pageId={pageId}
        filePath={previewFilePath}
        fileName={previewFileName}
        showSwitch={showSwitch}
        showRawText={showRawText}
        onToggleRawText={setShowRawText}
        textContent={rawTextContent}
        onClose={onClose}
      />

      <div className="flex-1 relative h-full mr-2 overflow-hidden min-w-0">
        <PreviewContent
          filePath={previewFilePath}
          fileName={previewFileName}
          extension={previewExtension}
          showRawText={showRawText}
          rawTextContent={rawTextContent}
          isTextLoading={isTextLoading}
          isTextCapable={isTextCapable}
          multimodalContent={multimodalContent}
          currentTime={previewCurrentTime}
          highlightRange={previewHighlightRange}
          isPrivate={isPrivate}
        />
      </div>
    </div>
  )
}

export default SplitPreviewPanel
