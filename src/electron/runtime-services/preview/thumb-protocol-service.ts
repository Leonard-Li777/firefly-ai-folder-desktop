/**
 * `ff-thumb://` 缩略图协议宿主服务
 *
 * 薄胶水层：将主进程既有单例（databaseService、thumbnailService、Electron nativeImage）
 * 注入 `@pro/perf/thumb-protocol-adapter`，在 `app.whenReady()` 后注册 `ff-thumb` 协议处理器，
 * 并订阅工作区增删事件实时刷新内存白名单 Set。
 */

import { nativeImage, protocol } from 'electron'
import { logger, LogCategory } from '@firefly/shared'
import {
  FF_THUMB_SCHEME,
  ThumbProtocolAdapter,
  type ThumbEncodedPayload
} from '@pro/perf/thumb-protocol-adapter'
import { databaseService } from '../database/database-service'
import { thumbnailService } from '../filesystem/thumbnail-service'
import { isDatabaseGateReady } from '../../main/region-lifecycle'

export class ThumbProtocolService {
  private static instance: ThumbProtocolService | null = null
  private adapter: ThumbProtocolAdapter
  private isRegistered = false
  private unsubscribeWhitelist: (() => void) | null = null

  private isDbReadyForWhitelist(): boolean {
    return isDatabaseGateReady() && databaseService.tryEnsureInitialized()
  }

  private constructor() {
    this.adapter = new ThumbProtocolAdapter({
      getWorkspacePaths: async () => {
        if (!this.isDbReadyForWhitelist()) {
          return []
        }
        const list = await databaseService.getWorkspaceDirectoriesWithStats()
        return Array.isArray(list)
          ? list.map((w: any) => (typeof w?.path === 'string' ? w.path : '')).filter(Boolean)
          : []
      },
      getCommonThumbnailsDir: () => thumbnailService.getThumbnailDirPath(),
      createNativeThumbnail: async (
        filePath: string,
        width: number
      ): Promise<ThumbEncodedPayload | null> => {
        if (typeof (nativeImage as any).createThumbnailFromPath !== 'function') {
          return null
        }
        const img = await (nativeImage as any).createThumbnailFromPath(filePath, {
          width,
          height: width
        })
        if (!img || img.isEmpty()) return null
        const pngBuf: Buffer = img.toPNG()
        if (!pngBuf || pngBuf.byteLength === 0) return null
        return { buffer: pngBuf, contentType: 'image/png' }
      },
      renderWithSharp: (filePath: string, width: number) =>
        thumbnailService.renderImageThumbnailBuffer(filePath, width)
    })
  }

  public static getInstance(): ThumbProtocolService {
    if (!ThumbProtocolService.instance) {
      ThumbProtocolService.instance = new ThumbProtocolService()
    }
    return ThumbProtocolService.instance
  }

  public initProtocolHandler(): void {
    if (this.isRegistered) return
    try {
      protocol.handle(FF_THUMB_SCHEME, request => {
        if (request.method.toUpperCase() !== 'OPTIONS' && !this.isDbReadyForWhitelist()) {
          return new Response('Database not ready', {
            status: 503,
            headers: {
              'Cache-Control': 'no-store',
              'Retry-After': '1',
              'Access-Control-Allow-Origin': '*'
            }
          })
        }
        return this.adapter.handleRequest(request)
      })
      this.isRegistered = true
      if (
        !this.unsubscribeWhitelist &&
        typeof databaseService.onWorkspaceWhitelistChanged === 'function'
      ) {
        this.unsubscribeWhitelist = databaseService.onWorkspaceWhitelistChanged(() => {
          void this.refreshWhitelist()
        })
      }
      void this.refreshWhitelist()
      logger.info(LogCategory.MAIN, '[ThumbProtocolService] ff-thumb:// 缩略图协议处理器注册成功')
    } catch (e: any) {
      logger.error(LogCategory.MAIN, `[ThumbProtocolService] 协议处理器注册异常: ${e?.message}`)
    }
  }

  public refreshWhitelist(): Promise<void> {
    if (!this.isDbReadyForWhitelist()) {
      logger.debug(
        LogCategory.MAIN,
        '[ThumbProtocolService] 数据库门控或实例尚未就绪，跳过缩略图白名单刷新'
      )
      return Promise.resolve()
    }
    return this.adapter.refreshWhitelist()
  }

  public getAdapter(): ThumbProtocolAdapter {
    return this.adapter
  }
}

export const thumbProtocolService = ThumbProtocolService.getInstance()
