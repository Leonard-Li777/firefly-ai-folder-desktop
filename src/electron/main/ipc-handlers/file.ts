import * as fs from 'fs'
import * as path from 'path'
import { app, ipcMain, BrowserWindow } from 'electron'
import { registerSafeIpcHandler, ERR_AUTH_REQUIRED } from './safe-ipc-handler'
import { getEditionPolicy } from '../../../shared/edition'
import { SingleVaultSwitcher } from '../workspace/single-vault-switch'
import { createLimiter, existsAsync } from '../../infra/fs'
import { databaseService } from '../../runtime-services/database/database-service'
import { fileWatcherService } from '../../runtime-services/filesystem/file-watcher-service'
import {
  loadIgnoreRules,
  shouldIgnoreFile
} from '../../runtime-services/analysis/analysis-ignore-service'
import {
  logger,
  LogCategory,
  getMimeTypeByExtension,
  normalizeForCache,
  analyzeSearchQuery,
  getSearchStopwordsSet
} from '@firefly/shared'
import { omniClient } from '../../services/omni-client'
import { t } from '@app/languages'
import type {
  FileInfo,
  FileItem,
  DirectoryItem,
  WorkspaceDirectory,
  FilteredFilesResponse
} from '@firefly/types'
import { virtualDirectoryService, syncedDirectories } from '../state'
import { trayService } from '../../runtime-services/system/tray-service'
import { DeviceBindService } from '../../runtime-services/system/device-bind-service'
import { LicenseService } from '../../runtime-services/system/license-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { getModularResourceDao } from '../../runtime-services/database/dao/modular-resource-dao'
import { workspaceAdmissionService } from '../../runtime-services/workspace/workspace-admission-service'
import { getDirectoryAccessErrorMessage } from './directory-error'
import {
  getDistributionUpdatePolicy,
  isFsAccessDeniedError
} from '../../runtime-services/system/distribution-channel'
import type { FsAccessDeniedPayload } from '../../../shared/types/update-state'

export { getDirectoryAccessErrorMessage } from './directory-error'

/**
 * 主进程创建工作目录写门禁短路断言（Spec v1.8 §3.2.4 / Ticket 02）：
 * - 测试豁免与 isEnvOverrideOrTestSync 严格同构；
 * - 优先同步检查 DEVICE_AUTH_TOKEN，命中则短路放行（不触发 checkLicenseStatus()）；
 * - 无 Token 时仅以 LicenseService.checkLicenseStatus() 权威结果为准（source === 'offline_file' && status === 'AUTHORIZED'），
 *   严禁以 fs.existsSync('license.dat') 替代授权校验。
 */
export async function assertWorkspaceCreationAuthorized(): Promise<void> {
  if (!getEditionPolicy().hasCapability('account_cloud_sync')) {
    return
  }
  if (process.env.NODE_ENV === 'test' && process.env.FIREFLY_TEST_REAL_AUTH_GATE !== '1') {
    return
  }
  const hasDeviceToken = Boolean(DeviceBindService.getInstance().getDeviceToken())
  if (hasDeviceToken) {
    return
  }
  const licenseResult = await LicenseService.getInstance().checkLicenseStatus()
  if (licenseResult?.source === 'offline_file' && licenseResult?.status === 'AUTHORIZED') {
    return
  }
  const err = new Error(t('创建工作目录前请先完成账号登录或企业离线授权')) as Error & {
    code: string
  }
  err.code = ERR_AUTH_REQUIRED
  throw err
}

/**
 * 统一识别受控文件夹 / Flatpak 沙箱目录访问被拒错误，并向所有活跃窗口派发结构化事件
 * `app:fs-access-denied`（不崩溃、不吞掉原错误、仅透传最小结构化载荷）
 */
export function emitFsAccessDeniedIfNeeded(error: unknown, targetPath?: string): boolean {
  const policy = getDistributionUpdatePolicy()
  if (!isFsAccessDeniedError(error, targetPath, policy.channel)) {
    return false
  }
  const payload: FsAccessDeniedPayload = {
    code: 'FS_ACCESS_DENIED',
    channel: policy.channel
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('app:fs-access-denied', payload)
    }
  }
  return true
}

export function registerFileIPCHandlers() {
  // 文件操作相关

  // 校验目录是否可写：通过实际创建并删除临时文件检测（比 fs.access 更可靠，尤其 Windows 上对目录的 W_OK 检查不准确）
  ipcMain.handle('check-directory-writable', async (_event, dirPath: string) => {
    try {
      // 目录不存在时先尝试创建（对应对话框中 createDirectory 选项）
      await fs.promises.mkdir(dirPath, { recursive: true })
      const probeFile = path.join(
        dirPath,
        `.write-test-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`
      )
      await fs.promises.writeFile(probeFile, '')
      await fs.promises.unlink(probeFile)
      return { writable: true }
    } catch (error) {
      logger.warn(LogCategory.MAIN, `目录无写权限: ${dirPath}`, error)
      emitFsAccessDeniedIfNeeded(error, dirPath)
      return { writable: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  // 探测工作目录画像（扩展名分布与推荐意图）
  ipcMain.handle('probe-directory-profile', async (_event, dirPath: string) => {
    if (typeof dirPath !== 'string' || !dirPath.trim()) {
      return {
        detectedIntent: 'fast_archive',
        confidence: 0,
        stats: {
          totalSampled: 0,
          countsByExt: {},
          docCount: 0,
          imageCount: 0,
          videoCount: 0,
          otherCount: 0,
          topExtensions: [],
          durationMs: 0,
          hitTimeBudget: false
        }
      }
    }
    try {
      const { directoryProfilerService } =
        await import('../../runtime-services/filesystem/directory-profiler-service')
      return await directoryProfilerService.probeProfile(dirPath)
    } catch (error) {
      logger.warn(LogCategory.MAIN, `嗅探目录画像失败: ${dirPath}`, error)
      emitFsAccessDeniedIfNeeded(error, dirPath)
      return {
        detectedIntent: 'fast_archive',
        confidence: 0,
        stats: {
          totalSampled: 0,
          countsByExt: {},
          docCount: 0,
          imageCount: 0,
          videoCount: 0,
          otherCount: 0,
          topExtensions: [],
          durationMs: 0,
          hitTimeBudget: false
        }
      }
    }
  })

  /**
   * @deprecated 仅保留向后兼容；新消费方请迁往分页文件列表管线。
   * 保持 Promise<FileInfo[]> 返回签名且严禁对无参调用做缺省静默截断；单次返回 > 500 行时记录告警日志。
   */
  ipcMain.handle('get-all-files', async (_event, options?: { limit?: number; offset?: number }) => {
    const startTime = performance.now()
    const files = await databaseService.getAllFiles(options?.limit, options?.offset)
    if (files.length > 500) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        '[IPC get-all-files] 已废弃接口单次返回超过 500 行，建议迁往分页管线',
        {
          rowCount: files.length,
          elapsedMs: Math.round(performance.now() - startTime),
          limit: options?.limit,
          offset: options?.offset
        }
      )
    }
    return files
  })

  registerSafeIpcHandler('add-file', async (event, file: FileInfo) => {
    await databaseService.addFile(file)
  })

  // 维护渲染进程 WebContents ID + 通道标识 到活跃搜索序号的映射，用于发射前丢弃过期推流（防多通道相互踩踏）
  const activeSearchSeqBySender = new Map<string, number>()

  // 记录最近一次搜索会话状态，用于测试探针桥
  const lastSearchSession = { activeRequestId: 0, lastPhase: 'idle' }
  if (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__) {
    const { ProbeBridgeService } =
      require('../../runtime-services/e2e/probe-bridge') as typeof import('../../runtime-services/e2e/probe-bridge')
    ProbeBridgeService.registerScopeHandler('search-session', async () => ({
      activeRequestId: lastSearchSession.activeRequestId,
      lastPhase: lastSearchSession.lastPhase
    }))
  }

  function getCurrentEmbeddingEpoch(): number {
    try {
      const dao = getModularResourceDao()
      const serving = dao?.epochs?.findServingEpochSync?.()
      return serving?.epoch ?? 1
    } catch {
      return 1
    }
  }

  ipcMain.handle(
    'search-workspace-files',
    async (
      event,
      keyword: string,
      workspacePath: string,
      options?: {
        stream?: boolean
        seq?: number
        channel?: string
        epoch?: number
        similarityThreshold?: number
      }
    ) => {
      // 真实目录搜索统一走数据库"文件全信息搜索"：
      // FTS 全字段（文件名/智能名/描述/内容/标签等）+ path/type/author/language/category LIKE，
      // 并包含未分析文件（通过基础字段兼容命中）
      const channel = options?.channel || 'default'
      const senderKey = `${event.sender.id}:${channel}`
      const searchSeq = options?.seq ?? 0
      const requestEpoch = options?.epoch ?? getCurrentEmbeddingEpoch()

      lastSearchSession.activeRequestId = searchSeq
      lastSearchSession.lastPhase = 'idle'

      if (options?.stream && options?.seq !== undefined) {
        if (!activeSearchSeqBySender.has(senderKey)) {
          event.sender.once('destroyed', () => {
            activeSearchSeqBySender.delete(senderKey)
          })
        }
        activeSearchSeqBySender.set(senderKey, options.seq)
      }

      const onProgress = options?.stream
        ? (
            phase: 'phase1' | 'phase2' | 'phase3',
            response: FilteredFilesResponse & { clipPending?: boolean }
          ) => {
            // 发射前背压丢弃守卫：校验当前通道的请求序号是否已被新请求取代
            const currentActiveSeq = activeSearchSeqBySender.get(senderKey)
            if (
              options?.seq !== undefined &&
              currentActiveSeq !== undefined &&
              searchSeq < currentActiveSeq
            ) {
              logger.debug(
                LogCategory.VIRTUAL_DIRECTORY,
                `[Search] 丢弃已过期的搜索任务推流: channel=${channel}, seq=${searchSeq}, active=${currentActiveSeq}, phase=${phase}`
              )
              return
            }

            if (event.sender.isDestroyed()) return

            const mappedPhase =
              phase === 'phase1' ? 'lexical' : phase === 'phase2' ? 'vector' : 'fusion'
            lastSearchSession.lastPhase = mappedPhase

            // E2E 故障注入点 1: search-phase-gate 门禁延迟（模拟冷态视觉模型等加载耗时）
            let gateDelayMs = 0
            if (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__) {
              const { FaultInjectorService } =
                require('../../runtime-services/e2e/fault-injector') as typeof import('../../runtime-services/e2e/fault-injector')
              const gate = FaultInjectorService.triggerIfArmed(
                'search-phase-gate',
                f => f.phase === mappedPhase
              )
              if (gate && gate.delayMs > 0) {
                gateDelayMs = gate.delayMs
              }
            }

            // E2E 故障注入点 2: search-phase-fail 故障抛错
            if (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__) {
              const { FaultInjectorService } =
                require('../../runtime-services/e2e/fault-injector') as typeof import('../../runtime-services/e2e/fault-injector')
              const fault = FaultInjectorService.triggerIfArmed(
                'search-phase-fail',
                f => f.phase === mappedPhase
              )
              if (fault) {
                const injectedErr = new Error(`Injected search phase failure: ${fault.phase}`)
                ;(injectedErr as any).code = fault.errorCode
                throw injectedErr
              }
            }

            const mappedItems = response.items.map(item => ({
              ...item,
              id: item.path,
              isSelected: item.isSelected ?? false
            }))
            ;(mappedItems as any).tokens = response.tokens ?? []

            const progressPayload = {
              phase,
              channel,
              seq: searchSeq,
              requestEpoch,
              items: mappedItems,
              total: response.total,
              tokens: response.tokens ?? [],
              // 工单 13：仅 phase2 会带此标记（冷态视觉模型首次加载中），phase3 到达即代表加载完成
              ...(response.clipPending ? { clipPending: true } : {}),
              ...((response as any).wemmSearchStatus
                ? { wemmSearchStatus: (response as any).wemmSearchStatus }
                : {})
            }

            const dispatchSend = () => {
              if (event.sender.isDestroyed()) return
              const activeSeqNow = activeSearchSeqBySender.get(senderKey)
              if (
                options?.seq !== undefined &&
                activeSeqNow !== undefined &&
                searchSeq < activeSeqNow
              ) {
                return
              }
              event.sender.send('search-workspace-files-progress', progressPayload)
            }

            if (gateDelayMs > 0) {
              setTimeout(dispatchSend, gateDelayMs)
            } else {
              dispatchSend()
            }
          }
        : undefined

      try {
        const result = await virtualDirectoryService.getFilteredFilesPaged({
          selectedTags: [],
          sortBy: 'name',
          sortOrder: 'asc',
          workspaceDirectoryPath: workspacePath,
          searchKeyword: keyword,
          includeUnanalyzed: true,
          similarityThreshold: options?.similarityThreshold,
          limit: 500,
          offset: 0,
          onProgress
        })
        // 保持与原有文件系统搜索返回格式一致：id 使用文件路径
        const items = result.items.map(item => ({
          ...item,
          id: item.path,
          isSelected: item.isSelected ?? false
        }))
        // 将提取的分词结果附加到数组属性上，兼容原有数组类型
        ;(items as any).tokens = result.tokens ?? []
        ;(items as any).requestEpoch = requestEpoch
        // 工单 13/流式防假空态：透传 clipPending 标记给 invoke 调用方
        if ((result as any).clipPending) {
          ;(items as any).clipPending = true
        }
        if ((result as any).wemmSearchStatus) {
          ;(items as any).wemmSearchStatus = (result as any).wemmSearchStatus
        }
        return items
      } catch (error) {
        logger.error(LogCategory.MAIN, '全信息搜索工作区文件失败:', error)
        const errorCode = (error as any)?.code || 'E_SEARCH_FAILED'
        const errorMessage = (error as any)?.message || String(error)
        lastSearchSession.lastPhase = 'failed'

        if (options?.stream && !event.sender.isDestroyed()) {
          event.sender.send('search-workspace-files-progress', {
            phase: 'failed',
            channel,
            seq: searchSeq,
            requestEpoch,
            items: [],
            total: 0,
            tokens: [],
            errorCode,
            errorMessage
          })
        }
        const searchError = new Error(errorMessage)
        ;(searchError as any).code = errorCode
        throw searchError
      }
    }
  )

  ipcMain.handle('tokenize-text', async (_event, text: string) => {
    if (!text || !text.trim()) return []
    const searchStopwords = getSearchStopwordsSet()
    try {
      const omniTokens = await omniClient.tokenizeText(text)
      return analyzeSearchQuery(text, {
        extraTokens: omniTokens,
        extraStopwords: searchStopwords
      }).highlightTokens
    } catch (error) {
      logger.warn(LogCategory.MAIN, '文本分词降级为本地 SearchQueryAnalyzer:', error)
      return analyzeSearchQuery(text, {
        extraStopwords: searchStopwords
      }).highlightTokens
    }
  })

  ipcMain.handle('read-file-base64', async (event, filePath: string) => {
    try {
      const buffer = await fs.promises.readFile(filePath)
      const mimeType = getMimeTypeByExtension(filePath)
      return `data:${mimeType};base64,${buffer.toString('base64')}`
    } catch (error) {
      logger.error(LogCategory.MAIN, `[IPC] 读取文件转base64失败: ${filePath}`, error)
      throw error
    }
  })

  ipcMain.handle('read-file-buffer', async (event, filePath: string) => {
    try {
      const buffer = await fs.promises.readFile(filePath)
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    } catch (error) {
      logger.error(LogCategory.MAIN, `[IPC] 读取文件Buffer失败: ${filePath}`, error)
      throw error
    }
  })

  ipcMain.handle('write-file', async (event, filePath: string, content: string) => {
    try {
      await fs.promises.writeFile(filePath, content, 'utf-8')
      return { success: true }
    } catch (error) {
      logger.error(LogCategory.MAIN, `写入文件失败: ${filePath}`, error)
      throw error
    }
  })

  registerSafeIpcHandler(
    'add-workspace-directory',
    async (event, directory: WorkspaceDirectory) => {
      await assertWorkspaceCreationAuthorized()
      const wsId = await databaseService.addWorkspaceDirectory(directory)
      trayService
        .updateContextMenu()
        .catch(err => logger.warn(LogCategory.MAIN, '[IPC] 刷新托盘菜单失败:', err))
      return wsId
    }
  )
  ipcMain.handle('get-all-workspace-directories', async () => {
    if (!databaseService.tryEnsureInitialized()) {
      return []
    }
    try {
      return await databaseService.getAllWorkspaceDirectories()
    } catch (e) {
      return []
    }
  })
  ipcMain.handle('get-current-workspace-directory', async () => {
    if (!databaseService.tryEnsureInitialized()) {
      return null
    }
    return databaseService.getCurrentWorkspaceDirectory()
  })
  registerSafeIpcHandler('set-current-workspace-directory', async (event, targetPath: string) => {
    if (getEditionPolicy().getMaxWorkspaceCount() === 1) {
      const prevDir = databaseService.tryEnsureInitialized()
        ? ((await databaseService.getCurrentWorkspaceDirectory())?.path ?? null)
        : null
      const switcher = new SingleVaultSwitcher(app.getPath('userData'))
      await switcher.switchVault(prevDir, targetPath, {
        quiesceActiveTasks: async () => {
          const { analysisQueueService } =
            await import('../../runtime-services/analysis-queue-service')
          await analysisQueueService.pause?.()
        },
        purgeInternalIndex: async () => {
          syncedDirectories.clear()
        },
        rebindWorkspace: async boundRoot => {
          await databaseService.setCurrentWorkspaceDirectory(boundRoot)
        }
      })
    } else {
      await databaseService.setCurrentWorkspaceDirectory(targetPath)
    }
    // 切换当前工作目录时，若分析队列正在运行且新当前目录有待分析任务，立即将其置顶优先分析
    import('../../runtime-services/analysis-queue-service')
      .then(({ analysisQueueService }) => analysisQueueService.prioritizeWorkspaceIfRunning())
      .catch(err =>
        logger.warn(LogCategory.MAIN, '[IPC] 切换工作目录后调整分析队列优先级失败:', err)
      )
    trayService
      .updateContextMenu()
      .catch(err => logger.warn(LogCategory.MAIN, '[IPC] 刷新托盘菜单失败:', err))
    BrowserWindow.getAllWindows().forEach((win: any) => {
      if (!win.isDestroyed()) win.webContents.send('workspace-directories-updated')
    })
  })

  ipcMain.handle('read-directory', async (event, dirPath: string) => {
    try {
      // 首次登录延迟建库前，跳过目录同步登记与虚拟目录清理，避免 syncedDirectories 被空跑污染及未建库报错
      const dbReady = databaseService.tryEnsureInitialized()
      if (dbReady && !syncedDirectories.has(dirPath)) {
        logger.info(LogCategory.MAIN, `[Main] 首次访问目录，触发同步: ${dirPath}`)
        syncedDirectories.add(dirPath)
        // TM-13: 插入超 100 时按 FIFO 批量裁回 50，取代 5 分钟周期定时器
        if (syncedDirectories.size > 100) {
          const entries = Array.from(syncedDirectories)
          syncedDirectories.clear()
          entries.slice(-50).forEach(dir => syncedDirectories.add(dir))
        }
        fileWatcherService.syncDirectory(dirPath).catch(err => {
          const isPermErr = emitFsAccessDeniedIfNeeded(err, dirPath)
          if (isPermErr) {
            logger.warn(LogCategory.MAIN, '[Main] 权限不足，跳过异步同步目录:', { dirPath })
          } else {
            logger.error(LogCategory.MAIN, '[Main] 异步同步目录失败:', { dirPath, error: err })
          }
          // 失败时从已同步缓存中剔除，允许用户授权后刷新重试
          syncedDirectories.delete(dirPath)
        })
      }
      const files: FileItem[] = []
      const directories: DirectoryItem[] = []
      const ignoreRules = loadIgnoreRules()

      const isReadingVirtualDirectory = dirPath.split(/[\\\/]/).includes('.VirtualDirectory')
      const effectiveIgnoreRules = isReadingVirtualDirectory
        ? ignoreRules.filter(r => r.value !== '.VirtualDirectory')
        : ignoreRules

      const [entries, workspace] = await Promise.all([
        fs.promises.readdir(dirPath, { withFileTypes: true }),
        dbReady ? databaseService.findRootWorkspaceDirectory(dirPath) : Promise.resolve(null),
        dbReady && virtualDirectoryService
          ? virtualDirectoryService.cleanupVirtualDirectory(dirPath).catch(e => {
              logger.warn(LogCategory.MAIN, '[IPC] 清理虚拟目录失败:', dirPath, e)
            })
          : Promise.resolve()
      ])

      const loadedFilePaths = new Set<string>()
      const siblingFileNames = entries.filter(e => e.isFile()).map(e => e.name)
      const workspaceId = workspace?.id ? Number(workspace.id) : undefined

      if (workspaceId !== undefined) {
        const dbFiles = await databaseService.getFilesByParentPath(dirPath, workspaceId)
        const statLimiter = createLimiter(32)

        await Promise.all(
          dbFiles.map(async file => {
            const safePath = file.path || ''
            const safeName = file.name || path.basename(safePath) || 'unknown'

            if (shouldIgnoreFile(safePath, safeName, effectiveIgnoreRules)) {
              logger.debug(LogCategory.MAIN, `[Main] 过滤掉数据库中被忽略的文件: ${safePath}`)
              return
            }

            // 工作区准入规则裁决（包含规则 + 专属排除规则 + 伴生保护）
            if (
              !workspaceAdmissionService.shouldAdmitFile(
                workspaceId,
                safePath,
                false,
                siblingFileNames
              )
            ) {
              return
            }

            let fileStatus = file.status ?? 1
            const exists = await statLimiter(() => existsAsync(safePath))
            if (fileStatus === 1 && !exists) {
              fileStatus = 0
              databaseService.updateFileStatus(file.id, 0).catch(() => {})
            } else if (fileStatus === 0 && exists) {
              fileStatus = 1
              databaseService.updateFileStatus(file.id, 1).catch(() => {})
            }

            const showMissing =
              ConfigOrchestrator.getInstance().getValue<boolean>('SHOW_MISSING_FILES') ?? true
            if (!showMissing && fileStatus === 0) {
              return
            }

            loadedFilePaths.add(safePath)

            let fileSize = file.size
            if (fileSize === null || fileSize === undefined) {
              try {
                const stats = await fs.promises.stat(file.path)
                fileSize = stats.size
              } catch (e) {
                fileSize = 0
              }
            }

            files.push({
              id: file.id,
              status: fileStatus,
              name: safeName,
              smartName: file.smartName || undefined,
              path: safePath,
              parentPath: dirPath,
              size: fileSize,
              extension: file.extension || path.extname(safePath).toLowerCase(),
              modifiedAt: file.modifiedAt ? new Date(file.modifiedAt) : new Date(),
              isSelected: false,
              isAnalyzed: !!file.isAnalyzed,
              lastAnalyzedAt: file.lastAnalyzedAt ? new Date(file.lastAnalyzedAt) : undefined,
              thumbnailPath: file.thumbnailPath || undefined,
              qualityScore: file.qualityScore || undefined
            })
          })
        )
      }

      await Promise.all(
        entries.map(async entry => {
          const fullPath = path.join(dirPath, entry.name)
          if (entry.isDirectory()) {
            if (
              entry.name === '.VirtualDirectory' ||
              shouldIgnoreFile(fullPath, entry.name, effectiveIgnoreRules)
            )
              return
            if (
              workspaceId !== undefined &&
              !workspaceAdmissionService.shouldAdmitFile(workspaceId, fullPath, true)
            )
              return
            try {
              const stats = await fs.promises.stat(fullPath)
              directories.push({
                id: `${fullPath}:${stats.mtime.getTime()}`,
                name: entry.name,
                path: fullPath,
                parentPath: dirPath,
                isDirectory: true,
                modifiedAt: stats.mtime
              })
            } catch (e) {
              logger.warn(LogCategory.MAIN, '[IPC] 读取目录状态失败:', fullPath, e)
            }
          } else if (entry.isFile()) {
            if (
              loadedFilePaths.has(fullPath) ||
              shouldIgnoreFile(fullPath, entry.name, effectiveIgnoreRules)
            )
              return
            if (
              workspaceId !== undefined &&
              !workspaceAdmissionService.shouldAdmitFile(
                workspaceId,
                fullPath,
                false,
                siblingFileNames
              )
            )
              return
            try {
              const stats = await fs.promises.stat(fullPath)
              files.push({
                id: `disk-${fullPath}:${stats.mtime.getTime()}`,
                name: entry.name,
                path: fullPath,
                parentPath: dirPath,
                size: stats.size,
                extension: path.extname(entry.name).toLowerCase(),
                modifiedAt: stats.mtime,
                isSelected: false,
                isAnalyzed: false
              })
            } catch (e) {
              logger.warn(LogCategory.MAIN, '[IPC] 读取文件状态失败:', fullPath, e)
            }
          }
        })
      )

      files.sort((a, b) => a.name.localeCompare(b.name))
      directories.sort((a, b) => a.name.localeCompare(b.name))

      // 从 file_units 表查询目录的单元标记
      if (directories.length > 0) {
        const dirPaths = directories.map(d => d.path)
        const placeholders = dirPaths.map(() => '?').join(',')
        const unitRows = databaseService.db
          ?.prepare(
            `SELECT path, type, grouping_reason, grouping_confidence FROM file_units WHERE path IN (${placeholders})`
          )
          .all(...dirPaths) as
          | Array<{
              path: string
              type: string
              grouping_reason: string
              grouping_confidence: number
            }>
          | undefined
        if (unitRows && unitRows.length > 0) {
          const unitMap = new Map(unitRows.map(r => [r.path, r]))
          for (const dir of directories) {
            const unit = unitMap.get(dir.path)
            if (unit) {
              ;(dir as any).isUnit = true
              ;(dir as any).unitType = unit.type
              ;(dir as any).unitReason = unit.grouping_reason
              ;(dir as any).unitConfidence = unit.grouping_confidence
            }
          }
        }
      }

      return { files, directories }
    } catch (error) {
      logger.error(LogCategory.MAIN, '读取目录失败:', error)
      emitFsAccessDeniedIfNeeded(error, dirPath)
      const errorMessage = error instanceof Error ? error : new Error(String(error))
      const errorCode = (errorMessage as any).code
      throw new Error(getDirectoryAccessErrorMessage(dirPath, errorCode, errorMessage.message))
    }
  })
}
