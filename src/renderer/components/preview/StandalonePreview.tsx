/**
 * 独立预览窗口组件
 * 用于新窗口预览模式，仅依赖 Flyfish + 少量 electronAPI
 * 不依赖主应用的任何 Zustand store 或路由系统
 */
import React, { useCallback } from 'react'
import { t } from '@app/languages'
import { MaterialIcon } from '../../lib/utils'
import { resolvePreviewExtension } from '../../lib/preview-utils'
import { usePreviewContent } from '../file-explorer/hooks/usePreviewContent'
import { PreviewContent } from '../file-explorer/PreviewContent'
import { ErrorBoundary } from '../common/ErrorBoundary'
import { Label } from '../ui/label'
import { Switch } from '../ui/switch'
import { useIsPrivateFile } from '../file-explorer/hooks/useIsPrivateFile'

const StandalonePreview: React.FC = () => {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || window.location.search)
  const filePath = params.get('path') || ''
  const fileName = filePath.split(/[\\/]/).pop() || ''
  const ext = resolvePreviewExtension({ filePath, fileName })

  const isPrivate = useIsPrivateFile({ filePath })

  const {
    showRawText,
    setShowRawText,
    rawTextContent,
    isTextLoading,
    isTextCapable,
    showSwitch,
    needsFallbackRawText
  } = usePreviewContent({ filePath, fileName, extension: ext })

  const handleOpenExternal = useCallback(() => {
    if (filePath) {
      window.electronAPI?.utils?.openFileWithDefaultApp?.(filePath)
    }
  }, [filePath])

  const handleClose = useCallback(() => {
    window.close()
  }, [])

  return (
    <div className="h-screen w-screen flex flex-col bg-background text-foreground overflow-hidden">
      {/* 工具栏 */}
      <div className="flex-none h-11 flex items-center justify-between px-3 border-b border-border bg-muted/20 shrink-0">
        <span className="text-sm font-medium truncate min-w-0" title={fileName}>
          {fileName}
        </span>
        <div className="flex items-center gap-1 ml-auto shrink-0">
          {showSwitch && (
            <div className="flex items-center gap-1 mr-1 border-r border-border pr-1 shrink-0">
              <Label
                htmlFor="preview-raw-toggle"
                className="text-xs cursor-pointer text-muted-foreground select-none hidden sm:inline"
              >
                {t('原文')}
              </Label>
              <Switch
                id="preview-raw-toggle"
                checked={!showRawText}
                onCheckedChange={checked => setShowRawText(!checked)}
                className="scale-75"
              />
              <Label
                htmlFor="preview-raw-toggle"
                className="text-xs cursor-pointer text-muted-foreground select-none hidden sm:inline"
              >
                {t('预览')}
              </Label>
            </div>
          )}
          <button
            onClick={handleOpenExternal}
            className="inline-flex items-center justify-center gap-1.5 text-xs h-7 px-2 rounded-md hover:bg-muted transition-colors whitespace-nowrap"
            title={t('默认程序打开')}
          >
            <MaterialIcon icon="open_in_browser" className="text-sm shrink-0" />
            <span className="hidden sm:inline">{t('默认程序打开')}</span>
          </button>
          <button
            onClick={handleClose}
            className="inline-flex items-center justify-center h-7 w-7 rounded-md hover:bg-muted transition-colors shrink-0"
            title={t('关闭')}
          >
            <MaterialIcon icon="close" className="text-sm" />
          </button>
        </div>
      </div>

      {/* 预览内容：复用 PreviewContent，确保独立窗口同样遵守 PreviewRouter 优先级链与插件沙箱路由 */}
      <div className="flex-1 overflow-hidden relative">
        <ErrorBoundary>
          <PreviewContent
            filePath={filePath}
            fileName={fileName}
            extension={ext}
            showRawText={showRawText || needsFallbackRawText}
            rawTextContent={rawTextContent}
            isTextLoading={isTextLoading}
            isTextCapable={isTextCapable || needsFallbackRawText}
            isPrivate={isPrivate}
          />
        </ErrorBoundary>
      </div>
    </div>
  )
}

export default StandalonePreview
