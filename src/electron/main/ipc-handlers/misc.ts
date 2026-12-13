import { loggingService } from '../../runtime-services/system/logging-service'
import * as fs from 'fs'
import { promises as fsp } from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ipcMain, app, shell, BrowserWindow, nativeImage } from 'electron'
import { existsAsync, mkdirp, safeUnlink, statOrNull } from '../../infra/fs'
import { safeClipboard } from '../../utils/safe-clipboard'
import { resolveAppRegion } from '../worktree-env'
import { iconExtractorClient } from '../icon-extractor-client'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { databaseService } from '../../runtime-services/database/database-service'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import { shouldLazyRecomputeLegacyMachineResult } from '../../runtime-services/analysis-queue-service/legacy-template-recompute'
import { omniClient } from '../../services/omni-client'
import {
  logger,
  LogCategory,
  ResourceLocator,
  getMimeTypeByExtension,
  getSiteDomain,
  isDecodableImage
} from '@firefly/shared'
import { SystemIdentityService } from '../../runtime-services/system/system-identity-service'
import { LicenseService, LicenseStatus } from '../../runtime-services/system/license-service'
import { cloudAnalysisService } from '@firefly/server'
import { userTierService } from '../../runtime-services/user-tier/user-tier-service'
import { invitationService } from '../../runtime-services/invitation/invitation-service'
import { libreOfficeDetector } from '../../runtime-services/system/libreoffice-detector'
import {
  registerFfmpegIpcHandlers,
  registerVideoStreamIpcHandlers
} from '../../runtime-services/ipc'
import { t } from '@app/languages'
import { coreEngine, fileCleanupService, orphanGcScheduler } from '../state'
import { initializeHardwareDetection as initializeHardwareDetectionFn } from '../initialization'
import { loadIgnoreRules } from '../../runtime-services/analysis/analysis-ignore-service'
import {
  externalAppLauncher,
  type DeepLinkTargetPayload
} from '../../runtime-services/system/external-app-launcher'
import {
  STARTUP_TIMELINE_DIAGNOSTIC_FILENAME,
  isEnabled as isStartupTimelineEnabled,
  recordRendererMark
} from '@pro/perf/startup-timeline'
import { getDistributionUpdatePolicy } from '../../runtime-services/system/distribution-channel'
import { MS_STORE_PDP_URI, MS_STORE_WEB_URL } from '../../../shared/types/update-state'
import { registerSafeIpcHandler } from './safe-ipc-handler'

/**
 * 校验 open-external 允许放行的外部链接：
 * 维持 http:/https: 白名单，仅对 Microsoft Store PDP URI 做严格字符串全等放行。
 */
export function isAllowedExternalUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url || url !== url.trim()) return false
  if (url === MS_STORE_PDP_URI) return true
  try {
    const parsedUrl = new URL(url)
    return (
      (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') &&
      Boolean(parsedUrl.hostname)
    )
  } catch {
    return false
  }
}

/**
 * 依据主进程可信分发策略分流下载页外链：
 * - standalone：打开对应区域官网 /download
 * - msix：改打开 Microsoft Store PDP URI，失败时回退至 Web 商品页
 * - flatpak：静默返回
 */
export async function handleOpenDownloadPage(
  policy = getDistributionUpdatePolicy()
): Promise<void> {
  if (policy.managedByStore) {
    if (policy.channel === 'msix') {
      try {
        await shell.openExternal(MS_STORE_PDP_URI)
      } catch (e) {
        logger.warn(LogCategory.MAIN, '[IPC] 打开 Microsoft Store 页面失败，回退 Web 页:', e)
        await shell.openExternal(MS_STORE_WEB_URL).catch(webErr => {
          logger.warn(LogCategory.MAIN, '[IPC] 打开 Microsoft Store Web 回退页失败:', webErr)
        })
      }
    }
    return
  }
  // 下载页跟随当前客户端区域域名（区域表唯一事实源：@firefly/shared 的 SITE_DOMAINS）
  await shell.openExternal(`${getSiteDomain(resolveAppRegion())}/download`).catch(e => {
    logger.warn(LogCategory.MAIN, '[IPC] 打开下载页面失败:', e)
  })
}

export function registerMiscIPCHandlers() {
  ipcMain.handle('system:get-run-id', async () => {
    return loggingService.getRunId()
  })

  ipcMain.handle('system:bind-posthog-session', async (_event, sessionId: string) => {
    loggingService.bindSessionId(sessionId)
  })
  ipcMain.handle('app:relaunch', async () => {
    logger.debug(LogCategory.IPC, '准备重启应用...')
    const windows = BrowserWindow.getAllWindows()
    windows.forEach(win => {
      if (!win.isDestroyed()) {
        win.destroy()
      }
    })
    app.relaunch()
    app.exit(0)
  })

  ipcMain.handle('show-item-in-folder', async (event, filePath: string) => {
    try {
      logger.debug(LogCategory.MAIN, '[Main] 在资源管理器中定位文件:', filePath)
      shell.showItemInFolder(filePath)
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, '[Main] 定位文件失败:', error)
      throw error
    }
  })

  ipcMain.handle('copy-file-to-clipboard', async (event, filePath: string) => {
    try {
      logger.debug(LogCategory.MAIN, '[Main] 复制文件到剪贴板:', filePath)
      const normalizedPath =
        process.platform === 'win32' ? path.win32.normalize(filePath) : filePath
      await safeClipboard.writeFiles([normalizedPath])
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, '[Main] 复制文件失败:', error)
      throw error
    }
  })

  ipcMain.handle('copy-files-to-clipboard', async (event, filePaths: string[]) => {
    try {
      logger.debug(LogCategory.MAIN, '[Main] 复制多个文件到剪贴板:', filePaths)
      if (!filePaths || filePaths.length === 0) return { success: false }
      const normalizedPaths =
        process.platform === 'win32' ? filePaths.map(p => path.win32.normalize(p)) : filePaths
      await safeClipboard.writeFiles(normalizedPaths)
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, '[Main] 复制多个文件失败:', error)
      throw error
    }
  })

  // 原生跨应用文件拖出：由渲染端 dragstart 同步触发，兜底合法 1x1 PNG 防止空 icon 抛错
  const FALLBACK_DRAG_ICON_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAHklEQVQ4T2NkYGD4z0ABYBw1gGE0DBhGwwADBgAAAP//AwA7fQABh82hGQAAAABJRU5ErkJggg==',
    'base64'
  )
  ipcMain.on(
    'files:start-drag',
    (event, payload: { filePaths?: string[]; iconDataUrl?: string }) => {
      try {
        const rawPaths = Array.isArray(payload?.filePaths)
          ? payload.filePaths.filter(p => typeof p === 'string' && p.trim().length > 0)
          : []
        if (rawPaths.length === 0) return

        const files =
          process.platform === 'win32' ? rawPaths.map(p => path.win32.normalize(p)) : rawPaths

        let icon = payload?.iconDataUrl
          ? nativeImage.createFromDataURL(payload.iconDataUrl)
          : nativeImage.createEmpty()
        if (icon.isEmpty()) {
          icon = nativeImage.createFromBuffer(FALLBACK_DRAG_ICON_PNG)
        }

        if (files.length === 1) {
          event.sender.startDrag({ file: files[0], icon })
        } else {
          event.sender.startDrag({ file: files[0], files, icon })
        }
      } catch (error) {
        logger.warn(LogCategory.MAIN, '[Main] 原生文件拖出失败:', error)
      }
    }
  )

  ipcMain.handle('copy-text-to-clipboard', async (event, text: string) => {
    try {
      const normalizedText = typeof text === 'string' ? text : String(text ?? '')
      await safeClipboard.writeText(normalizedText)
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, '[Main] 复制文本到剪贴板失败:', error)
      return { success: false }
    }
  })

  ipcMain.handle('read-text-from-clipboard', async () => {
    try {
      return await safeClipboard.readText()
    } catch (error) {
      logger.error(LogCategory.MAIN, '[Main] 读取剪贴板文本失败:', error)
      return ''
    }
  })

  ipcMain.handle('units/get-by-file', async (event, fileId: number) => {
    return await databaseService.getUnitsForFile(fileId)
  })
  ipcMain.handle('units/get-by-path', async (event, filePath: string) => {
    return await databaseService.getUnitsForPath(filePath)
  })

  ipcMain.handle('get-file-analysis-result', async (event, filePath: string) => {
    try {
      // 入参非空守卫：渲染进程可能在文件路径就绪前发起查询，
      // 空路径直接返回 null，避免触发无效数据库查询与告警日志
      if (!filePath) return null
      logger.debug(LogCategory.MAIN, '[IPC] 获取文件分析结果请求:', { filePath })
      let result = await databaseService.getFileAnalysisResult(filePath)

      // 兜底防护：如果数据库没有该文件记录，但物理文件实际存在，
      // 仅读取基础文件系统属性返回，绝不调用 Omni 微服务消耗额外算力
      if (!result) {
        const stats = await statOrNull(filePath)
        if (stats) {
          const ext = path.extname(filePath).replace(/^\./, '').toLowerCase()
          const mimeType = getMimeTypeByExtension(ext)
          result = {
            path: filePath,
            name: path.basename(filePath),
            size: stats.size,
            type: ext.toUpperCase(),
            mimeType,
            createdAt: stats.birthtime,
            modifiedAt: stats.mtime,
            accessedAt: stats.atime,
            isAnalyzed: false,
            category: {
              label: ext,
              mime_type: mimeType,
              description: `${ext.toUpperCase()} File`
            },
            metadata: {
              FileSize: stats.size,
              FileCreateDate: stats.birthtime?.toISOString(),
              FileModifyDate: stats.mtime?.toISOString(),
              FileAccessDate: stats.atime?.toISOString(),
              FileTypeExtension: ext.toUpperCase()
            }
          }
        }
      }

      // Ticket 11 / ADR-0081：存量旧模板 machine 结果惰性重算探测（严格豁免 user / ai）
      if (result && result.isAnalyzed && shouldLazyRecomputeLegacyMachineResult(result)) {
        result.needsLazyRecompute = true
        logger.debug(
          LogCategory.MAIN,
          '[IPC] 命中旧版机器模板签名，标记惰性重算（豁免 user/ai）:',
          { filePath, smart_name_source: result.smart_name_source }
        )
      }

      return result
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 获取文件分析结果失败:', error)
      throw error
    }
  })

  ipcMain.handle('delete-file-tag', async (event, filePath: string, tagId: number) => {
    try {
      const db = databaseService.db
      if (!db) throw new Error('数据库未初始化')
      const fileRow = db
        .prepare('SELECT file_fingerprint FROM workspace_files WHERE path = ?')
        .get(filePath) as { file_fingerprint: string } | undefined
      if (!fileRow) return { success: false, error: '文件不存在' }
      const tagRow = db
        .prepare('SELECT code FROM file_tags_private WHERE code = ? OR name = ?')
        .get(tagId, tagId) as { code: string } | undefined
      const targetCode = tagRow?.code || String(tagId)
      db.prepare('DELETE FROM file_tag_relations WHERE file_fingerprint = ? AND tag_code = ?').run(
        fileRow.file_fingerprint,
        targetCode
      )
      databaseService.syncFTSTags(fileRow.file_fingerprint)
      const { notifySmartClusterWorkspaceMutated } =
        await import('@pro/smart-clustering/smart-clustering-orchestrator')
      notifySmartClusterWorkspaceMutated()
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 删除标签失败:', error)
      return { success: false, error: String(error) }
    }
  })

  // 预览即时图片转码
  ipcMain.handle('preview/get-temp-image', async (event, filePath: string) => {
    try {
      logger.debug(LogCategory.MAIN, '[IPC] 预览即时图片转码请求:', { filePath })
      const db = databaseService.db
      if (!db) throw new Error('数据库未连接')
      const workspaceFile = (await db
        .prepare(
          `
        SELECT wf.file_fingerprint, wf.name, wf.workspace_id
        FROM workspace_files wf
        WHERE wf.path = ?
      `
        )
        .get(filePath)) as any

      if (!workspaceFile) {
        throw new Error(t('未在工作空间找到该文件信息'))
      }

      const rootDir = await databaseService.getWorkspaceDirectoryById(workspaceFile.workspace_id)

      const { thumbnailService } =
        await import('../../runtime-services/filesystem/thumbnail-service')
      // 仅对可解码图片转码；dwg/dxf 等 CAD 矢量与 RAW 格式图像解码器无法读取，直接返回失败
      if (!isDecodableImage(filePath)) {
        return { success: false, error: t('不支持的图片格式') }
      }
      const result = await thumbnailService.getOrGenerateOriginalTranscodedImage(
        filePath,
        workspaceFile.file_fingerprint,
        workspaceFile.name,
        rootDir?.path
      )
      return result
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 预览即时图片转码失败:', error)
      return { success: false, error: String(error) }
    }
  })

  // 预览读取限流文本
  ipcMain.handle('preview/read-text-limit', async (event, filePath: string, limit = 100000) => {
    try {
      const stats = await fs.promises.stat(filePath)
      const size = stats.size

      // 纯文本预览最大读取字节数（约100KB）：文件超过该大小时只截取前 100KB，
      // 避免对大文件整体读取与解码导致预览卡顿
      const MAX_TEXT_PREVIEW_BYTES = 104857

      const fd = await fs.promises.open(filePath, 'r')
      const readBytes = Math.min(size, MAX_TEXT_PREVIEW_BYTES)
      const buffer = Buffer.alloc(readBytes)
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0)
      await fd.close()

      const subBuffer = buffer.subarray(0, bytesRead)

      const jschardet = await import('jschardet')
      const iconv = await import('iconv-lite')

      let encoding = 'utf-8'
      try {
        const detected = jschardet.default.detect(subBuffer.toString('binary'))
        if (detected && detected.confidence > 0.8) {
          encoding = detected.encoding.toLowerCase()
        }
      } catch (e) {
        logger.warn(LogCategory.MAIN, '检测编码失败，默认utf-8:', e)
      }

      let text = iconv.default.decode(subBuffer, encoding)

      let isTruncated = false
      if (text.length > limit) {
        text = text.substring(0, limit)
        isTruncated = true
      } else if (size > subBuffer.length) {
        isTruncated = true
      }

      return { success: true, text, isTruncated, size }
    } catch (error) {
      logger.error(LogCategory.MAIN, '[IPC] 读取预览文本失败:', error)
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('get-directory-analysis-result', async (event, dirPath: string) => {
    return await databaseService.getDirectoryAnalysisResult(dirPath)
  })

  ipcMain.handle('get-user-home-path', async () => os.homedir())
  ipcMain.handle('join-path', async (event, basePath: string, relativePath: string) =>
    path.join(basePath, relativePath)
  )

  // 获取系统/文件关联图标（用于无缩略图时展示），主进程缓存避免重复读取
  const fileIconCache = new Map<string, string>()
  const FILE_ICON_CACHE_MAX = 500

  /**
   * 解析 Windows 快捷方式（.lnk）指向的实际目标路径。
   * 若解析失败或目标不存在，回退到原始 .lnk 路径。
   */
  const resolveShortcutTarget = async (filePath: string): Promise<string> => {
    if (process.platform !== 'win32') return filePath
    try {
      const details = shell.readShortcutLink(filePath)
      let target = details?.target
      // 个别快捷方式 target 可能被引号包裹，去掉首尾引号
      if (typeof target === 'string' && target.startsWith('"') && target.endsWith('"')) {
        target = target.slice(1, -1)
      }
      if (target && (await existsAsync(target))) return target
    } catch {
      // 解析失败（如 Store/UWP 快捷方式）时回退到 .lnk 本身
    }
    return filePath
  }

  ipcMain.handle('get-file-icon', async (event, filePath: string, size?: string) => {
    // 临时调试日志：定位崩溃与图标请求的相对位置
    logger.debug(
      LogCategory.MAIN,
      `[IPC] get-file-icon 调用: ${filePath} size=${size ?? 'undefined'}`
    )
    try {
      // 空路径/非字符串路径直接返回 null，避免空路径传入原生模块（extract-file-icon）
      // 触发底层野指针或崩溃
      if (!filePath || typeof filePath !== 'string' || filePath.trim() === '') return null
      const iconSize = ['small', 'normal', 'large'].includes(size || '')
        ? (size as 'small' | 'normal' | 'large')
        : 'small'
      // .lnk 快捷方式先解析目标路径，取目标文件的专属图标（而非通用的快捷方式图标）
      const targetPath = filePath.toLowerCase().endsWith('.lnk')
        ? await resolveShortcutTarget(filePath)
        : filePath
      // 防御性校验：解析后的目标路径若仍为空，直接返回，不进入原生模块调用
      if (!targetPath || targetPath.trim() === '') return null
      const cacheKey = `${targetPath}:${iconSize}`
      if (fileIconCache.has(cacheKey)) return fileIconCache.get(cacheKey)

      // Windows 下优先使用 extract-file-icon 提取 256x256 高清 PNG 图标。
      // 该调用涉及 Windows Shell COM API 且为同步阻塞操作，已下沉到独立子进程执行
      // （见 icon-extractor-client.ts），避免主进程事件循环被阻塞，并规避
      // "Must be called on Chrome_UIThread" 线程校验崩溃。
      // 子进程不可用或提取失败时返回 null，降级为 Electron 原生 app.getFileIcon。
      let dataUrl: string | null = null
      if (iconExtractorClient.isSupported()) {
        const startedAt = Date.now()
        const pngBuffer = await iconExtractorClient.extractIcon(targetPath)
        // 调试日志：记录高清提取耗时与结果
        logger.debug(
          LogCategory.MAIN,
          `[IPC] extract-file-icon 提取: ${targetPath} bytes=${pngBuffer?.length ?? 0} 耗时=${Date.now() - startedAt}ms`
        )
        if (pngBuffer && pngBuffer.length > 0) {
          dataUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`
        }
      }

      if (!dataUrl) {
        const icon = await app.getFileIcon(targetPath, { size: iconSize })
        if (!icon || icon.isEmpty()) return null
        dataUrl = icon.toDataURL()
      }

      fileIconCache.set(cacheKey, dataUrl)
      // 简单 LRU 淘汰：缓存超限时删除最早的一项
      if (fileIconCache.size > FILE_ICON_CACHE_MAX) {
        const firstKey = fileIconCache.keys().next().value
        if (firstKey) fileIconCache.delete(firstKey)
      }
      return dataUrl
    } catch (error) {
      logger.warn(LogCategory.MAIN, `[IPC] 获取文件图标失败: ${filePath}`, error)
      return null
    }
  })

  ipcMain.handle('reset-file-analysis', async (event, fileId: string) => {
    try {
      await analysisQueueService.deleteItemByPath(fileId)
      try {
        const { fileAnalysisService } = await import('@firefly/core-engine')
        fileAnalysisService.removeFromQueue(fileId)
      } catch {
        // 忽略旧引擎清理异常
      }
      const resetFingerprints = await databaseService.resetFileAnalysis(fileId)
      omniClient.clearTaxonomyTreeCache()
      if (resetFingerprints && resetFingerprints.length > 0) {
        omniClient.deleteVectors(resetFingerprints).catch(err => {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            '重置单文件级联清理 Omni 向量失败（将在下一次重启时自愈）',
            { count: resetFingerprints.length, err }
          )
        })
      }
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, `重置文件分析失败: ${fileId}`, error)
      return { success: false, message: t('未知错误') }
    }
  })

  // 文件清理相关
  ipcMain.handle('file-cleanup/delete-file', async (event, fileId: string) => {
    if (!fileCleanupService) throw new Error(t('文件清理服务未初始化'))
    const res = await fileCleanupService.deleteFileAndCleanup(Number(fileId))
    // [Issue 04 Step 1] 删除后防抖触发孤儿指纹两阶段对账（合并连续删除为一次）
    orphanGcScheduler?.scheduleAfterDelete()
    const { notifySmartClusterWorkspaceMutated } =
      await import('@pro/smart-clustering/smart-clustering-orchestrator')
    notifySmartClusterWorkspaceMutated()
    return res
  })
  ipcMain.handle('file-cleanup/batch-delete-files', async (event, fileIds: string[]) => {
    if (!fileCleanupService) throw new Error(t('文件清理服务未初始化'))
    const res = await fileCleanupService.batchDeleteFiles(fileIds.map(id => Number(id)))
    orphanGcScheduler?.scheduleAfterDelete()
    const { notifySmartClusterWorkspaceMutated } =
      await import('@pro/smart-clustering/smart-clustering-orchestrator')
    notifySmartClusterWorkspaceMutated()
    return res
  })

  ipcMain.handle('empty-folder/scan', async (event, workspaceDirectoryPath: string) => {
    const { EmptyFolderScanner } = await import('@firefly/core-engine')
    if (!databaseService.db) throw new Error(t('数据库未连接'))
    const scanner = new EmptyFolderScanner(databaseService.db)
    const ignoreRules = loadIgnoreRules()
    return await scanner.scanEmptyFolders(workspaceDirectoryPath, ignoreRules as any)
  })
  ipcMain.handle('empty-folder/delete', async (event, folderPaths: string[]) => {
    const { EmptyFolderScanner } = await import('@firefly/core-engine')
    if (!databaseService.db) throw new Error(t('数据库未连接'))
    const scanner = new EmptyFolderScanner(databaseService.db)
    return await scanner.deleteEmptyFolders(folderPaths)
  })

  registerFfmpegIpcHandlers()
  registerVideoStreamIpcHandlers()

  ipcMain.handle('get-machine-id', async () => SystemIdentityService.getInstance().getMachineId())
  ipcMain.handle('license/get-status', async () => {
    const { getPerfFlagsSnapshot } = await import('../perf-flags')
    const { app } = await import('electron')
    const perfFlags = getPerfFlagsSnapshot(app.getPath('userData'))
    if (perfFlags.startup.licenseLocalFirst) {
      return LicenseService.getInstance().checkLocalLicenseFast()
    }
    return LicenseService.getInstance().checkLicenseStatus(true)
  })
  ipcMain.handle('license/check-online', async () => {
    try {
      await initializeHardwareDetectionFn(true)
      const result = await LicenseService.getInstance().checkLicenseStatus(true)
      if (result.status === LicenseStatus.AUTHORIZED)
        await ConfigOrchestrator.getInstance().updateValue('MACHINE_REGISTERED', true)
      return result
    } catch (e) {
      return { status: LicenseStatus.UNAUTHORIZED, error: t('网络连接失败') }
    }
  })
  ipcMain.handle('license/get-invitation-code', async () =>
    LicenseService.getInstance().getInvitationCode()
  )
  ipcMain.handle('license/get-ident-code', async () => LicenseService.getInstance().getIdentCode())
  ipcMain.handle('license/get-base64-code', async () => LicenseService.getInstance().getIdentCode())
  ipcMain.handle('license/activate', async (_event, licenseCode: string) =>
    LicenseService.getInstance().activate(licenseCode)
  )

  ipcMain.handle('userTier/getProfile', async () => {
    return await userTierService.getProfile()
  })
  ipcMain.handle('userTier/syncFromCloud', async () => {
    const machineId = SystemIdentityService.getInstance().getMachineId()
    await userTierService.syncLocalCacheAndNotify(machineId)
    return await userTierService.getProfile()
  })

  ipcMain.handle('userTier/getConsumptionDetails', async () => {
    return await userTierService.getConsumptionDetails()
  })

  ipcMain.handle('userTier/checkQuota', async (_, operation) => {
    return await userTierService.checkQuota(operation)
  })

  ipcMain.handle(
    'userTier/spendFirecores',
    async (_event, firecores: number, type?: string, metadata?: Record<string, any>) => {
      return await userTierService.spendFirecores(
        firecores,
        (type as any) || 'spend_unlock_analysis',
        metadata
      )
    }
  )

  ipcMain.handle('app:getWorktreeInfo', async () => {
    const { initWorktreeEnvironment } = await import('../worktree-env')
    return initWorktreeEnvironment()
  })

  ipcMain.handle('open-file-with-default-app', async (event, filePath: string) => {
    const result = await shell.openPath(filePath)
    if (result) throw new Error(result)
    return { success: true }
  })
  ipcMain.handle(
    'system:launch-external-deeplink',
    async (_event, payload: DeepLinkTargetPayload) => {
      if (
        !payload ||
        typeof payload !== 'object' ||
        typeof payload.filePath !== 'string' ||
        !payload.filePath.trim()
      ) {
        return {
          success: false,
          appUsed: 'system_default',
          fallbackToDefault: false,
          error: 'Invalid deep link payload: filePath is required and must be a non-empty string'
        }
      }
      const sanitizedPayload: DeepLinkTargetPayload = {
        filePath: payload.filePath.trim(),
        category: payload.category,
        seekSeconds:
          typeof payload.seekSeconds === 'number' &&
          Number.isFinite(payload.seekSeconds) &&
          payload.seekSeconds >= 0
            ? payload.seekSeconds
            : undefined,
        pageNumber:
          typeof payload.pageNumber === 'number' &&
          Number.isFinite(payload.pageNumber) &&
          payload.pageNumber >= 1
            ? Math.floor(payload.pageNumber)
            : undefined,
        lineNumber:
          typeof payload.lineNumber === 'number' &&
          Number.isFinite(payload.lineNumber) &&
          payload.lineNumber >= 1
            ? Math.floor(payload.lineNumber)
            : undefined
      }
      return await externalAppLauncher.launch(sanitizedPayload)
    }
  )
  ipcMain.handle('open-path-in-explorer', async (event, dirPath: string) => {
    const result = await shell.openPath(dirPath)
    if (result) throw new Error(result)
    return { success: true }
  })

  ipcMain.handle('preprocess-text-file', async (_event, filePath: string) => {
    try {
      const stat = await fs.promises.stat(filePath)
      const MAX_SIZE = 1024 * 1024 // 1MB
      let buffer: Buffer
      if (stat.size > MAX_SIZE) {
        const fd = await fs.promises.open(filePath, 'r')
        buffer = Buffer.alloc(MAX_SIZE)
        await fd.read(buffer, 0, MAX_SIZE, 0)
        await fd.close()
        logger.debug(LogCategory.MAIN, `[预处理] 文件超过1MB，已截取前1MB: ${filePath}`)
      } else {
        buffer = await fs.promises.readFile(filePath)
      }

      const isUtf8 = (() => {
        try {
          const decoder = new TextDecoder('utf-8', { fatal: true })
          decoder.decode(buffer)
          return true
        } catch {
          return false
        }
      })()

      if (isUtf8 && stat.size <= MAX_SIZE) {
        return filePath
      }

      const encodingsToTry = [
        'utf-8',
        'gbk',
        'shift-jis',
        'euc-jp',
        'iso-2022-jp',
        'big5',
        'euc-kr'
      ]
      let decoded = ''
      let usedEncoding = ''
      for (const enc of encodingsToTry) {
        try {
          const decoder = new TextDecoder(enc, { fatal: true })
          decoded = decoder.decode(buffer)
          usedEncoding = enc
          if (enc === 'utf-8' && decoded.includes('\uFFFD')) {
            decoded = ''
            continue
          }
          break
        } catch {
          continue
        }
      }

      if (!decoded) {
        const fallbackDecoder = new TextDecoder('utf-8', { fatal: false })
        decoded = fallbackDecoder.decode(buffer)
        usedEncoding = 'utf-8'
      }

      const tempDir = app.getPath('temp')
      const ext = path.extname(filePath)
      const baseName = path.basename(filePath, ext)
      const tempFilePath = path.join(tempDir, `${baseName}_preview_${Date.now()}${ext}`)
      await fs.promises.writeFile(tempFilePath, decoded, 'utf-8')
      logger.debug(
        LogCategory.MAIN,
        `[预处理] 文本预览文件已处理（编码: ${usedEncoding}）: ${filePath} -> ${tempFilePath}`
      )
      return tempFilePath
    } catch (error) {
      logger.error(LogCategory.MAIN, `[预处理] 文本文件预处理失败: ${filePath}`, error)
      return filePath
    }
  })
  ipcMain.handle('delete-preprocessed-file', async (_event, filePath: string) => {
    try {
      const tempDir = app.getPath('temp')
      if (filePath.startsWith(tempDir) && filePath.includes('_preview_')) {
        if (await existsAsync(filePath)) {
          await safeUnlink(filePath)
          logger.debug(LogCategory.MAIN, `[预处理] 已成功清理预览临时文件: ${filePath}`)
        }
      }
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, `[预处理] 清理预览临时文件失败: ${filePath}`, error)
      return { success: false, error: String(error) }
    }
  })
  ipcMain.handle('detect-libreoffice', async () => {
    try {
      return await libreOfficeDetector.detectLibreOffice()
    } catch (e) {
      return { installed: false, error: String(e) }
    }
  })
  ipcMain.handle('open-external', async (event, url: string) => {
    if (typeof url !== 'string' || !url) {
      return { success: false, error: t('无效的 URL') }
    }
    if (!isAllowedExternalUrl(url)) {
      try {
        new URL(url)
        return { success: false, error: t('仅允许 http: 和 https: 协议') }
      } catch {
        return { success: false, error: t('无效的 URL') }
      }
    }
    try {
      await shell.openExternal(url)
      return { success: true }
    } catch (e) {
      if (url === MS_STORE_PDP_URI) {
        logger.warn(LogCategory.MAIN, '[IPC] 打开 Microsoft Store 页面失败:', e)
        return { success: false, error: t('无法打开应用商店页面') }
      }
      return { success: false, error: t('无效的 URL') }
    }
  })

  ipcMain.handle('get-resources-path', async () => {
    return ResourceLocator.getBaseResourceDir()
  })

  ipcMain.handle('core-engine-enqueue-file', async (event, input: any) => {
    if (!coreEngine) throw new Error(t('核心引擎未初始化'))
    return await coreEngine.enqueueFile(input)
  })
  ipcMain.handle('core-engine-enqueue-files', async (event, inputs: any[]) => {
    if (!coreEngine) throw new Error(t('核心引擎未初始化'))
    return await coreEngine.enqueueFiles(inputs)
  })
  ipcMain.handle('core-engine-analyze-now', async (event, fileId: number) => {
    if (!coreEngine) throw new Error(t('核心引擎未初始化'))
    return await coreEngine.analyzeNow(fileId)
  })
  ipcMain.handle('core-engine-start-queue', async () => {
    if (!coreEngine) throw new Error(t('核心引擎未初始化'))
    await coreEngine.startQueue()
  })
  ipcMain.handle('core-engine-stop-queue', async () => {
    if (!coreEngine) throw new Error(t('核心引擎未初始化'))
    await coreEngine.stopQueue()
  })
  ipcMain.handle('core-engine-get-queue-snapshot', () => coreEngine?.getQueueSnapshot())
  ipcMain.handle('core-engine-get-dimensions', async (event, language: string) =>
    coreEngine?.getDimensions(language as any)
  )
  // 创世基线已废除维度扩展审批流，保留安全空实现防崩溃
  ipcMain.handle('core-engine-approve-dimension-expansion', async () => {})
  ipcMain.handle('core-engine-reject-dimension-expansion', async () => {})
  ipcMain.handle('core-engine-get-pending-expansions', async () => [])
  ipcMain.handle('core-engine-is-initialized', () => coreEngine?.isInitialized() || false)
  ipcMain.handle('omni/getVersion', async () => {
    const { omniService } = await import('../../runtime-services/system/omni-service')
    return await omniService.getVersion()
  })

  // 获取基础AI引擎（Omni）状态：running = 进程探活成功，version = 引擎版本号
  // 供 Footer 在高级AI引擎禁用时展示基础AI引擎的启动/连接状态
  ipcMain.handle('omni/getStatus', async () => {
    const { omniService } = await import('../../runtime-services/system/omni-service')
    const running = await omniService.checkHealth()
    let version: string | null = null
    if (running) {
      const v = await omniService.getVersion()
      version = v && v !== '0.1.0' ? v : null
    }
    return { running, version }
  })

  ipcMain.handle(
    'system:write-diagnostic-log',
    async (event, filename: string, content: string) => {
      if (filename === STARTUP_TIMELINE_DIAGNOSTIC_FILENAME) {
        if (!isStartupTimelineEnabled()) {
          return { success: true }
        }
        try {
          const payload = JSON.parse(content)
          recordRendererMark(payload)
          return { success: true }
        } catch (err: any) {
          logger.warn(LogCategory.MAIN, '[StartupTimeline] 渲染端打点解析失败:', err?.message)
          return { success: false, error: err?.message || 'invalid startup timeline payload' }
        }
      }
      try {
        const { platformAdapter } = await import('@firefly/electron-llamaIndex-service')
        const logsDir = path.join(platformAdapter.getAppDataPath(), 'logs')
        await mkdirp(logsDir)
        const targetPath = path.join(logsDir, filename)
        await fsp.writeFile(targetPath, content, 'utf8')
        logger.debug(LogCategory.MAIN, `[Diagnostic] DOM 变动诊断报告已成功写入本地: ${targetPath}`)
        return { success: true, path: targetPath }
      } catch (err: any) {
        logger.error(LogCategory.MAIN, `[Diagnostic] 写入诊断报告失败:`, err)
        return { success: false, error: err.message }
      }
    }
  )

  ipcMain.on('renderer-error', (event, errorInfo) => {
    logger.error(LogCategory.RENDERER, '渲染进程出错:', errorInfo)
  })
  ipcMain.on('open-download-page', () => {
    void handleOpenDownloadPage()
  })

  // 端侧工作流语义打分 (Stage B)
  ipcMain.handle('score-workflow-semantics', async (_event, request) => {
    const { WorkflowSemanticMatcherService } =
      await import('../../runtime-services/workflow/workflow-semantic-matcher-service')
    return WorkflowSemanticMatcherService.getInstance().scoreWorkflowSemantics(request)
  })

  // 本地推理引擎已外置为 Tier 2 独立应用（firefly-ai-engine），
  // 引擎状态由 engine-bridge IPC（engine-bridge/*）暴露给渲染层。

  // Spec §2.2 / §2.3（Ticket 04 & 05）：主库正文 FTS 就绪态、手动存储优化、深度诊断与损坏隔离重启生产 IPC
  registerSafeIpcHandler('database:get-body-index-ready', () => {
    return { bodyIndexReady: databaseService.isBodyIndexReady() }
  })
  registerSafeIpcHandler('database:run-storage-optimization', async () => {
    return await databaseService.runPhaseBStorageOptimization({ forceIgnoreThrottle: true })
  })
  registerSafeIpcHandler('database:run-deep-integrity-check', async () => {
    return await databaseService.runDeepIntegrityCheck()
  })
  registerSafeIpcHandler('database:confirm-quarantine-relaunch', async () => {
    return await databaseService.confirmQuarantineAndRelaunch()
  })

  if (
    !app.isPackaged ||
    process.env.IS_INTEGRATION_TEST === 'true' ||
    process.env.IS_E2E_TEST === 'true'
  ) {
    logger.debug(LogCategory.MAIN, '[IPC] 注册数据库直连 IPC 处理程序 (开发/测试模式)')
    ipcMain.handle('database/execute-get', async (event, sql: string, params: any[]) => {
      const db = databaseService.db
      if (!db) throw new Error(t('数据库未初始化'))
      const stmt = db.prepare(sql)
      return stmt.get(...params)
    })
    ipcMain.handle('database/execute-all', async (event, sql: string, params: any[]) => {
      const db = databaseService.db
      if (!db) throw new Error(t('数据库未初始化'))
      const stmt = db.prepare(sql)
      return stmt.all(...params)
    })
    ipcMain.handle('database/execute-run', async (event, sql: string, params: any[]) => {
      const db = databaseService.db
      if (!db) throw new Error(t('数据库未初始化'))
      const stmt = db.prepare(sql)
      return stmt.run(...params)
    })
    ipcMain.handle('cloud-sync/trigger-sync', async () => {
      const { cloudSyncWorker } = await import('../../runtime-services/ai/cloud-sync-worker')
      return await cloudSyncWorker.trySync()
    })
  }
}
