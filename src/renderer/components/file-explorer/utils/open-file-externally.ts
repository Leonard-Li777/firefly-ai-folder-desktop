import { t } from '@app/languages'
import { logger, LogCategory } from '@firefly/shared'
import { toast } from '../../common/Toast'

/**
 * 使用系统默认应用打开外部文件，统一上报错误日志与大白话提示。
 * 下沉至 file-explorer/utils/ 以避免 SplitPreviewPanel 等基础组件反向依赖 FileList hooks。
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
