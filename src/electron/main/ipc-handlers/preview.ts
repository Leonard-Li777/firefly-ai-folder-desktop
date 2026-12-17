/**
 * 预览资源与会话 IPC 处理程序
 * 遵循规格书 docs/specs/file-previewer-engine-and-custom-extensions-spec.md (v1.2)
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { ipcMain } from 'electron'
import {
  previewResourceService,
  thumbProtocolService,
  localMediaProtocolService
} from '../../runtime-services/preview'
import { getActivePluginPreviewerEvents } from '../../runtime-services/preview/plugin-previewer-bridge'
import { logger, LogCategory } from '@firefly/shared'

export interface DesignCoverPreviewResult {
  success: boolean
  dataUrl?: string
  bytes?: number
  mimeType?: string
  reason?: 'invalid_path' | 'not_found' | 'no_cover' | 'error'
  error?: string
}

const MAX_DESIGN_COVER_BYTES = 10 * 1024 * 1024 // 10 MiB 上限，防止异常封面撑爆 IPC/内存

export function isUnsafePreviewFilePath(rawPath: unknown): boolean {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return true
  if (rawPath.includes('\0')) return true
  // 拒绝 UNC / 设备路径（\\server\share、\\?\、\\.\）与相对路径
  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) return true
  if (!path.isAbsolute(rawPath)) return true
  const segments = rawPath.split(/[\\/]+/)
  return segments.some(seg => seg === '..')
}

export function detectCoverImageMimeType(buf: Buffer): string {
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  return 'image/webp'
}

export function registerPreviewIPCHandlers(): void {
  // 初始化 ff-preview / ff-thumb / ff-media 协议处理器
  previewResourceService.initProtocolHandler()
  thumbProtocolService.initProtocolHandler()
  localMediaProtocolService.initProtocolHandler()

  // 挂载会话
  ipcMain.handle('preview:mount-session', async (_event, sessionId: string, filePath: string) => {
    try {
      return previewResourceService.mountSession(sessionId, filePath)
    } catch (err: any) {
      logger.error(LogCategory.MAIN, `[IPC:preview:mount-session] 异常: ${err?.message}`)
      return false
    }
  })

  // 卸载会话
  ipcMain.handle('preview:unmount-session', async (_event, sessionId: string) => {
    try {
      return previewResourceService.unmountSession(sessionId)
    } catch (err: any) {
      logger.error(LogCategory.MAIN, `[IPC:preview:unmount-session] 异常: ${err?.message}`)
      return false
    }
  })

  // 按需调用 Omni Tier 0/1 封面引擎（GET /api/cover，默认 1024px WebP）获取专业设计/RAW/纹理高清代表图
  ipcMain.handle(
    'preview:get-design-cover',
    async (_event, filePath: string): Promise<DesignCoverPreviewResult> => {
      if (isUnsafePreviewFilePath(filePath)) {
        return { success: false, reason: 'invalid_path' }
      }
      let realPath: string
      try {
        realPath = await fs.promises.realpath(filePath)
        const stat = await fs.promises.stat(realPath)
        if (!stat.isFile()) {
          return { success: false, reason: 'not_found' }
        }
        await fs.promises.access(realPath, fs.constants.R_OK)
      } catch {
        return { success: false, reason: 'not_found' }
      }

      try {
        const { omniService } = await import('../../runtime-services/system/omni-service')
        const coverBuffer = await omniService.getFileCover(realPath)
        if (!coverBuffer || coverBuffer.length === 0) {
          return { success: false, reason: 'no_cover' }
        }
        if (coverBuffer.byteLength > MAX_DESIGN_COVER_BYTES) {
          logger.warn(
            LogCategory.MAIN,
            `[IPC:preview:get-design-cover] 封面体积超限 (${coverBuffer.byteLength} bytes > ${MAX_DESIGN_COVER_BYTES}): ${realPath}`
          )
          return {
            success: false,
            reason: 'error',
            error: 'Cover image exceeds maximum allowed size'
          }
        }
        const mimeType = detectCoverImageMimeType(coverBuffer)
        return {
          success: true,
          dataUrl: `data:${mimeType};base64,${coverBuffer.toString('base64')}`,
          bytes: coverBuffer.byteLength,
          mimeType
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.MAIN,
          `[IPC:preview:get-design-cover] 获取设计代表图失败 (${realPath}): ${err?.message}`
        )
        return {
          success: false,
          reason: 'error',
          error: err?.message || String(err)
        }
      }
    }
  )

  // 查询当前已激活插件的预览器列表（供渲染进程启动期水合 PreviewRouter）
  ipcMain.handle('preview:get-active-plugin-previewers', async () => {
    return getActivePluginPreviewerEvents()
  })

  logger.info(LogCategory.MAIN, '[IPC] 预览资源 IPC 处理程序注册完成')
}
