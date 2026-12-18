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

  // 接收前端预览面板或后台低并发快照窗口回写的缩略图（PNG/WebP/JPEG DataURL），
  // 统一压缩为 512px WebP 写入全局 CAS 缩略图目录并回写 workspace_files.thumbnail_path
  ipcMain.handle(
    'preview:save-renderer-thumbnail',
    async (
      _event,
      filePath: string,
      dataUrl: string
    ): Promise<{ success: boolean; thumbnailPath?: string; error?: string }> => {
      if (isUnsafePreviewFilePath(filePath)) {
        return { success: false, error: 'invalid_path' }
      }
      if (
        typeof dataUrl !== 'string' ||
        !/^data:image\/(png|webp|jpeg);base64,/i.test(dataUrl) ||
        dataUrl.length > 8 * 1024 * 1024
      ) {
        return { success: false, error: 'invalid_data_url' }
      }

      try {
        const { databaseService } = await import('../../runtime-services/database/database-service')
        const { thumbnailService } =
          await import('../../runtime-services/filesystem/thumbnail-service')
        const { rendererThumbnailBackfillService } =
          await import('../../runtime-services/filesystem/renderer-thumbnail-backfill-service')
        const { BrowserWindow } = await import('electron')

        const db = databaseService.db
        if (!db) return { success: false, error: 'db_unavailable' }

        const normalizedPath = path.resolve(filePath)
        const row = db
          .prepare(
            `SELECT file_fingerprint FROM workspace_files
             WHERE path = ? OR LOWER(path) = LOWER(?)
             ORDER BY id DESC LIMIT 1`
          )
          .get(filePath, normalizedPath) as { file_fingerprint: string | null } | undefined

        const fingerprint = row?.file_fingerprint
        if (!fingerprint) {
          return { success: false, error: 'fingerprint_not_found' }
        }

        const base64Body = dataUrl.slice(dataUrl.indexOf(',') + 1)
        const rawBuf = Buffer.from(base64Body, 'base64')
        if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_DESIGN_COVER_BYTES) {
          return { success: false, error: 'invalid_image_size' }
        }

        const outputPath = await thumbnailService.ensureThumbnailPathForFingerprint(fingerprint)
        const sharpMod = await import('sharp')
        const sharpFn = ((sharpMod as any).default ?? sharpMod) as any
        await sharpFn(rawBuf)
          .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 85 })
          .toFile(outputPath)

        db.prepare(`UPDATE workspace_files SET thumbnail_path = ? WHERE file_fingerprint = ?`).run(
          outputPath,
          fingerprint
        )

        thumbnailService.clearNegativeCache()
        rendererThumbnailBackfillService.notifyThumbnailSaved(filePath)

        const parentDir = path.dirname(filePath)
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('thumbnail-updated', {
              filePath,
              fileFingerprint: fingerprint,
              thumbnailPath: outputPath
            })
            win.webContents.send('directory-files-updated', parentDir)
          }
        }
        try {
          const { workspaceRuntimeContextService } =
            await import('../../runtime-services/system/workspace-runtime-context-service')
          workspaceRuntimeContextService.notifyChanged('renderer_thumbnail_saved')
        } catch {
          // ignore if runtime context service is not initialized
        }

        return { success: true, thumbnailPath: outputPath }
      } catch (err: any) {
        logger.warn(
          LogCategory.MAIN,
          `[IPC:preview:save-renderer-thumbnail] 保存渲染器缩略图失败 (${filePath}): ${err?.message}`
        )
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  logger.info(LogCategory.MAIN, '[IPC] 预览资源 IPC 处理程序注册完成')
}
