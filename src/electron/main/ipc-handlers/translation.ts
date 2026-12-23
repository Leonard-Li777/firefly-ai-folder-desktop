/**
 * 通用离线文本翻译 Electron IPC 处理器
 */

import { ipcMain } from 'electron'
import {
  getTextTranslationService,
  type QuickTranslateTextRequest,
  type QuickTranslateTextResult
} from '../../runtime-services/ai/text-translation-service'

export function registerTranslationIPCHandlers(): void {
  ipcMain.removeHandler('translation:translate-text')
  ipcMain.handle(
    'translation:translate-text',
    async (_event, req: QuickTranslateTextRequest): Promise<QuickTranslateTextResult> => {
      return await getTextTranslationService().translateText(req)
    }
  )
}
