import chokidar from 'chokidar'
import path from 'node:path'
import fs from 'node:fs'
import { existsAsync, readdirTyped, statOrNull, statOrThrow, mapLimit } from '../../infra/fs'
import {
  logger,
  LogCategory,
  isSubPath,
  calculateFileFingerprint,
  compileWhitelistExtSet,
  shouldIngressFile
} from '@firefly/shared'
import { databaseService } from '../database/database-service'
import { analysisQueueService } from '../analysis-queue-service'
import { loadIgnoreRules, shouldIgnoreFile } from '../analysis/analysis-exclusion-service'
import { isDeletedPathSuppressed } from './batch-delete-suppression'
import type { IIgnoreRule } from '@firefly/types'

export { shouldIngressFile }

/**
 * 文件监听服务类
 */
class FileWatcherService {
  private watchers: Map<number, ReturnType<typeof chokidar.watch>> = new Map()
  private workspaceWhitelistCache: Map<number, ReadonlySet<string> | null> = new Map()
  /** 工作区自动分析静默截止时间戳 (毫秒) */
  private autoWatchMuteUntil: Map<number, number> = new Map()
  private ignoreRules: IIgnoreRule[] = []
  private isInitialized = false
  private startAllTail: Promise<void> = Promise.resolve()
  private syncingPaths: Set<string> = new Set()
  private notificationTimers: Map<string, NodeJS.Timeout> = new Map()
  private processingFiles: Map<string, symbol> = new Map() // 防止同一文件并发重入（令牌归属锁，防误删他人锁）
  private lastSyncTime: Map<string, number> = new Map() // 记录每个目录的最后同步时间，防止频繁重复同步

  private fileEventLogTimers: Map<string, NodeJS.Timeout> = new Map()
  private fileEventLogCounts: Map<string, number> = new Map()
  private fileEventLogOmitted: Map<string, number> = new Map()
  private workspaceAdmissionServicePromise: Promise<
    (typeof import('../workspace/workspace-admission-service'))['workspaceAdmissionService']
  > | null = null

  private static readonly EVENT_TYPE_ADD = '新增'

  /**
   * 懒加载 WorkspaceAdmissionService，切断主进程冷启动对大词表/准入规则的静态依赖链
   */
  private getWorkspaceAdmissionService(): Promise<
    (typeof import('../workspace/workspace-admission-service'))['workspaceAdmissionService']
  > {
    if (!this.workspaceAdmissionServicePromise) {
      this.workspaceAdmissionServicePromise = import('../workspace/workspace-admission-service')
        .then(mod => mod.workspaceAdmissionService)
        .catch(err => {
          this.workspaceAdmissionServicePromise = null
          throw err
        })
    }
    return this.workspaceAdmissionServicePromise
  }

  private logFileEvent(eventType: '修改' | '新增' | '删除', filePath: string): void {
    if (!this.fileEventLogTimers.has(eventType)) {
      this.fileEventLogCounts.set(eventType, 0)
      this.fileEventLogOmitted.set(eventType, 0)

      const timer = setTimeout(() => {
        const omitted = this.fileEventLogOmitted.get(eventType) || 0
        if (omitted > 0) {
          logger.debug(LogCategory.FILE_WATCHER, `检测到文件${eventType}日志，已省略${omitted}个`)
        }
        this.fileEventLogTimers.delete(eventType)
      }, 1000)

      this.fileEventLogTimers.set(eventType, timer)
    }

    const count = this.fileEventLogCounts.get(eventType) || 0
    if (count < 5) {
      const actionText =
        eventType === FileWatcherService.EVENT_TYPE_ADD ? '新文件' : `文件${eventType}`
      logger.debug(LogCategory.FILE_WATCHER, `检测到${actionText}: ${filePath}`)
      this.fileEventLogCounts.set(eventType, count + 1)
    } else {
      this.fileEventLogOmitted.set(eventType, (this.fileEventLogOmitted.get(eventType) || 0) + 1)
    }
  }

  /**
   * 通知前端更新文件列表（带节流）
   * @param directoryPath 目录路径
   */
  private notifyDirectoryUpdate(directoryPath: string): void {
    if (this.notificationTimers.has(directoryPath)) {
      return
    }

    // 设置 300ms 的节流
    const timer = setTimeout(async () => {
      try {
        const { BrowserWindow } = await import('electron')
        const windows = BrowserWindow.getAllWindows()
        if (windows.length > 0) {
          logger.debug(LogCategory.FILE_WATCHER, `发送目录更新通知: ${directoryPath}`)
          windows.forEach(win => {
            if (!win.isDestroyed()) {
              win.webContents.send('directory-files-updated', directoryPath)
            }
          })
        }
      } catch (error) {
        logger.error(LogCategory.FILE_WATCHER, '发送目录更新通知失败:', error)
      } finally {
        this.notificationTimers.delete(directoryPath)
      }
    }, 300)

    this.notificationTimers.set(directoryPath, timer)
  }

  /**
   * 查询文件监听服务是否已完成冷启动初始化（含加载 ignoreRules 与自动监听目录）。
   */
  isReady(): boolean {
    return this.isInitialized
  }

  /**
   * 初始化文件监听服务
   */
  async initialize(): Promise<void> {
    if (this.isInitialized) {
      logger.warn(LogCategory.FILE_WATCHER, '文件监听服务已经初始化')
      return
    }

    try {
      logger.debug(LogCategory.FILE_WATCHER, '初始化文件监听服务...')

      // 加载忽略规则
      this.ignoreRules = loadIgnoreRules()
      logger.debug(LogCategory.FILE_WATCHER, `已加载 ${this.ignoreRules.length} 条忽略规则`)

      // 启动所有启用了 autoWatch 的工作目录的监听
      await this.startAllAutoWatchers()

      this.isInitialized = true
      logger.debug(LogCategory.FILE_WATCHER, '文件监听服务初始化成功')
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, '文件监听服务初始化失败:', error)
      throw error
    }
  }

  /**
   * 启动所有启用了 autoWatch 的工作目录的监听（J-11 第 2 步：串行门 + 工作区间让出事件循环）
   */
  async startAllAutoWatchers(): Promise<void> {
    const run = this.startAllTail.then(async () => {
      try {
        const directories = await databaseService.getAllWorkspaceDirectories()
        const autoWatchDirs = directories.filter(dir => dir.autoWatch && dir.isActive)

        logger.debug(LogCategory.FILE_WATCHER, `找到 ${autoWatchDirs.length} 个启用自动监听的目录`)

        for (let i = 0; i < autoWatchDirs.length; i++) {
          const directory = autoWatchDirs[i]
          if (directory.id) {
            await this.startWatching(directory.id, directory.path)
            if (i + 1 < autoWatchDirs.length) {
              await new Promise<void>(resolve => setImmediate(resolve))
            }
          }
        }
      } catch (error) {
        logger.error(LogCategory.FILE_WATCHER, '启动自动监听失败:', error)
        throw error
      }
    })
    this.startAllTail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /**
   * 开始监听指定目录
   * @param workspaceId 工作目录ID
   * @param directoryPath 目录路径
   */
  async startWatching(workspaceId: number, directoryPath: string): Promise<void> {
    try {
      // 如果已经在监听，先停止
      if (this.watchers.has(workspaceId)) {
        logger.debug(LogCategory.FILE_WATCHER, `目录 ${directoryPath} 已在监听中，先停止旧的监听器`)
        await this.stopWatching(workspaceId)
      }

      logger.debug(LogCategory.FILE_WATCHER, `开始监听目录: ${directoryPath}`)
      try {
        const admissionService = await this.getWorkspaceAdmissionService()
        const policy = admissionService.getEffectivePolicy(workspaceId)
        if (policy?.primaryExtensions) {
          this.workspaceWhitelistCache.set(workspaceId, policy.primaryExtensions)
        }
      } catch (err) {
        logger.warn(LogCategory.FILE_WATCHER, `加载工作区 ID: ${workspaceId} 过滤策略失败:`, err)
      }

      // 创建监听器
      const watcher = chokidar.watch(directoryPath, {
        persistent: true,
        ignoreInitial: true, // 不触发初始文件的事件
        depth: 1, // 监听根层级及其直接子目录，检测新子目录创建；文件变更由 addDir→syncDirectory 惰性扫描
        awaitWriteFinish: {
          stabilityThreshold: 2000, // 文件稳定2秒后才触发事件（等待文件写入完成）
          pollInterval: 250 // TM-04 / J-11 第3步（D-01）：在途文件轮询间隔收敛至 250ms
        },
        ignored: (filePath: string) => {
          // 检查是否应该忽略此文件
          const fileName = path.basename(filePath)
          return shouldIgnoreFile(filePath, fileName, this.ignoreRules)
        }
      })

      // 监听新增文件事件
      watcher.on('add', async (filePath: string) => {
        const allowedExts = this.workspaceWhitelistCache.get(workspaceId) ?? null
        if (!shouldIngressFile(filePath, false, allowedExts, this.ignoreRules)) {
          return
        }
        await this.handleFileAdded(workspaceId, directoryPath, filePath, true)
      })

      // 监听新增子目录事件——自动扫描新子目录中的文件（惰性加载）
      watcher.on('addDir', async (dirPath: string) => {
        // 忽略根目录本身的 addDir 事件
        if (dirPath === directoryPath) return
        // 忽略 .VirtualDirectory 及其内部的目录
        if (
          dirPath.includes(`${path.sep}.VirtualDirectory${path.sep}`) ||
          dirPath.endsWith(`${path.sep}.VirtualDirectory`)
        )
          return
        // 异步同步该子目录的文件到数据库（不阻塞监听器）
        this.syncDirectory(dirPath, true).catch(err => {
          logger.error(LogCategory.FILE_WATCHER, `同步新子目录失败: ${dirPath}`, err)
        })
      })

      // 监听文件修改事件
      watcher.on('change', async (filePath: string) => {
        const allowedExts = this.workspaceWhitelistCache.get(workspaceId) ?? null
        if (!shouldIngressFile(filePath, false, allowedExts, this.ignoreRules)) {
          return
        }
        await this.handleFileChanged(workspaceId, directoryPath, filePath, true)
      })

      // 监听文件删除事件
      watcher.on('unlink', async (filePath: string) => {
        await this.handleFileDeleted(workspaceId, directoryPath, filePath)
      })

      // 监听错误事件
      watcher.on('error', (error: unknown) => {
        const errorMessage = error instanceof Error ? error.message : String(error)
        logger.error(
          LogCategory.FILE_WATCHER,
          `监听目录 ${directoryPath} 时发生错误:`,
          errorMessage
        )
      })

      // 监听就绪事件
      watcher.on('ready', () => {
        logger.debug(LogCategory.FILE_WATCHER, `目录 ${directoryPath} 监听就绪`)
      })

      this.watchers.set(workspaceId, watcher)
      logger.debug(LogCategory.FILE_WATCHER, `成功启动对目录 ${directoryPath} 的监听`)
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, `启动目录监听失败: ${directoryPath}`, error)
      throw error
    }
  }

  /**
   * 停止监听指定目录
   * @param workspaceId 工作目录ID
   */
  async stopWatching(workspaceId: number): Promise<void> {
    try {
      const watcher = this.watchers.get(workspaceId)
      if (watcher) {
        await watcher.close()
        this.watchers.delete(workspaceId)
        this.workspaceWhitelistCache.delete(workspaceId)
        logger.debug(LogCategory.FILE_WATCHER, `已停止监听目录 ID: ${workspaceId}`)
      }
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, `停止目录监听失败 ID: ${workspaceId}`, error)
      throw error
    }
  }

  /**
   * 同步指定目录中的文件差异（即时对齐）
   * @param dirPath 目录路径
   * @param triggerAnalysis 是否触发新文件的分析
   */
  getWorkspaceWhitelist(workspaceId: number): ReadonlySet<string> | null {
    return this.workspaceWhitelistCache.get(workspaceId) ?? null
  }

  /**
   * 设置指定工作区在接下来的一段时间内静默自动分析 (例如调整包含排除规则期间)
   * 默认 30 秒，留足时间让规则变动、元数据对账与前端列表刷新彻底沉降
   */
  muteAutoWatch(workspaceId: number, durationMs = 30000): void {
    const until = Date.now() + durationMs
    this.autoWatchMuteUntil.set(workspaceId, until)
    logger.debug(
      LogCategory.FILE_WATCHER,
      `工作区 ${workspaceId} 自动监听分析已进入静默期 (${durationMs}ms，截止: ${new Date(until).toLocaleTimeString()})`
    )
  }

  /**
   * 检查指定工作区当前是否处于自动分析静默期
   */
  isAutoWatchMuted(workspaceId: number): boolean {
    const until = this.autoWatchMuteUntil.get(workspaceId)
    if (!until) return false
    if (Date.now() > until) {
      this.autoWatchMuteUntil.delete(workspaceId)
      return false
    }
    return true
  }

  updateWorkspaceWhitelist(workspaceId: number, patterns: string[] | null | undefined): void {
    this.workspaceWhitelistCache.set(workspaceId, compileWhitelistExtSet(patterns))
    logger.debug(LogCategory.FILE_WATCHER, `工作区 ID: ${workspaceId} 白名单已更新`)
  }

  async onWorkspacePolicyUpdated(workspaceId: number, policy: any): Promise<void> {
    const exts = policy?.primaryExtensions ? (Array.from(policy.primaryExtensions) as string[]) : []
    this.updateWorkspaceWhitelist(workspaceId, exts)
    // 规则调整时启动 30 秒充裕静默保护，留足时间处理包含和排除的变动，绝不触发自动补扫加入分析队列
    this.muteAutoWatch(workspaceId, 30000)
    try {
      const workspace = await databaseService.getWorkspaceDirectoryById(workspaceId)
      if (workspace?.path) {
        // 仅同步文件系统元数据供 FileList 渲染，triggerAnalysis 严格为 false
        this.syncDirectory(workspace.path, false).catch(err => {
          logger.warn(
            LogCategory.FILE_WATCHER,
            `工作区策略更新后元数据同步失败: ${workspace.path}`,
            err
          )
        })
      }
    } catch (err) {
      logger.warn(LogCategory.FILE_WATCHER, `查找工作区路径异常: ${workspaceId}`, err)
    }
  }

  async syncDirectory(dirPath: string, triggerAnalysis = false): Promise<void> {
    if (!this.isInitialized) {
      this.ignoreRules = loadIgnoreRules()
    }

    if (this.syncingPaths.has(dirPath)) {
      logger.debug(LogCategory.FILE_WATCHER, `目录正在同步中，跳过: ${dirPath}`)
      return
    }

    const now = Date.now()
    const lastSync = this.lastSyncTime.get(dirPath) || 0
    if (now - lastSync < 10000) {
      // 缩短到 5 秒以提高响应性
      logger.warn(LogCategory.FILE_WATCHER, `目录同步过于频繁，跳过: ${dirPath}`)
      return
    }
    this.lastSyncTime.set(dirPath, now)

    this.syncingPaths.add(dirPath)

    try {
      logger.debug(LogCategory.FILE_WATCHER, `开始全量同步目录: ${dirPath}`)

      // 1. 获取工作空间
      const workspace = await databaseService.findRootWorkspaceDirectory(dirPath)
      if (!workspace || !workspace.id) return

      let allowedExts = this.workspaceWhitelistCache.get(workspace.id)
      if (allowedExts === undefined && workspace.whitelist_patterns) {
        allowedExts = compileWhitelistExtSet(workspace.whitelist_patterns)
        this.workspaceWhitelistCache.set(workspace.id, allowedExts)
      }

      // 2. 单层级扫描磁盘文件与子目录（不递归子目录——子目录延迟到用户进入时同步）
      const diskFileMap = new Map<string, fs.Stats>()
      const diskDirSet = new Set<string>()

      // P0-1：目录存在判定 + 读取 + stat 全链路异步化，主进程不再被同步 I/O 阻塞。
      // existsAsync 与 existsSync 等价（内部复用 statOrNull，吞掉全部错误）。
      if (!(await existsAsync(dirPath))) return
      const entries = await readdirTyped(dirPath)

      // shouldIngressFile 门禁与 shouldIgnoreFile 短路位置保持不变：
      // 先按原顺序完成分流与门禁，再对通过门禁的文件并发 stat，最后按原索引回填。
      const filePaths: string[] = []
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name)
        if (shouldIgnoreFile(fullPath, entry.name, this.ignoreRules)) continue

        if (entry.isFile()) {
          // 门禁 B：白名单首行硬阻断，未准入文件彻底短路，绝对不触发 stat、落库与加入队列
          if (!shouldIngressFile(fullPath, false, allowedExts, this.ignoreRules)) continue
          filePaths.push(fullPath)
        } else if (entry.isDirectory()) {
          diskDirSet.add(fullPath)
        }
      }

      // mapLimit(32) 并发 stat 并按原索引回填；statOrThrow 保留原「stat 抛错进 catch」分支，
      // 失败仍记同级 logger.warn（原第 380-382 行行为），且不写入 diskFileMap。
      const statResults = await mapLimit(filePaths, 32, async fullPath => {
        try {
          return await statOrThrow(fullPath)
        } catch (e) {
          logger.warn(LogCategory.FILE_WATCHER, '同步目录时 stat 文件失败:', fullPath, e)
          return null
        }
      })
      filePaths.forEach((fullPath, index) => {
        const stats = statResults[index]
        if (stats) diskFileMap.set(fullPath, stats)
      })
      logger.debug(
        LogCategory.FILE_WATCHER,
        `单层级扫描完成，找到 ${diskFileMap.size} 个文件, ${diskDirSet.size} 个子目录: ${dirPath}`
      )

      // 3. 读取数据库记录（仅当前层级，不获取子目录文件）
      // SC-2：改走零 LEFT JOIN files 的专用覆盖索引查询（idx_wf_diff_cover），
      //       根治未分析文件（file_fingerprint IS NULL）因 files.size 为空而恒误判重扫的 Bug。
      //       先幂等解析当前目录 directory_id（addDirectory 已存在则复用）。
      const dirRecordId = await databaseService.addDirectory(dirPath, workspace.id)
      const dbFiles = await databaseService.getWorkspaceFilesForDiffScan(workspace.id, dirRecordId)
      const dbFileMap = new Map<string, any>()
      for (const file of dbFiles) {
        dbFileMap.set(file.path, file)
      }

      // 4. 对比并处理
      let added = 0,
        updated = 0,
        deleted = 0
      const filesToAdd: { filePath: string; stats: fs.Stats }[] = []

      // 处理新增和修改
      for (const [filePath, stats] of diskFileMap.entries()) {
        const dbFile = dbFileMap.get(filePath)

        if (!dbFile) {
          filesToAdd.push({ filePath, stats })
          added++
        } else {
          // SC-2：增量 diff 改用预计算列 wf.file_size + wf.mtime_ms（零依赖 files 表）。
          // 仅当老行 mtime_ms === 0（切片A 前遗留）时回退 modified_at 比对，杜绝未分析文件恒重扫。
          let changed: boolean
          if (dbFile.mtime_ms === 0) {
            const timeDiff = Math.abs(
              new Date(dbFile.modified_at || 0).getTime() - stats.mtime.getTime()
            )
            changed = timeDiff > 1000 || dbFile.file_size !== stats.size
          } else {
            changed =
              dbFile.file_size !== stats.size ||
              Math.abs(dbFile.mtime_ms - Math.trunc(stats.mtimeMs)) > 1000
          }
          if (changed) {
            await this.handleFileChanged(
              workspace.id,
              dirPath,
              filePath,
              triggerAnalysis || workspace.autoWatch,
              true
            )
            updated++
          }
        }
      }

      // 批量将新增文件写入数据库
      if (filesToAdd.length > 0) {
        logger.debug(
          LogCategory.FILE_WATCHER,
          `开始批量将 ${filesToAdd.length} 个文件写入数据库...`
        )
        await databaseService.addFilesFromPathsBatch(filesToAdd, workspace.id)
        logger.debug(LogCategory.FILE_WATCHER, `批量写入数据库完成`)
      }

      // 处理删除（仅处理当前目录下物理磁盘上确实已不存在的文件；
      // 被白名单/忽略规则过滤掉、未进入 diskFileMap 但磁盘仍存在的文件，以及权限/占用等非 ENOENT I/O 错误，
      // 绝不能误标为 status=0「原文件丢失」）
      for (const [pathInDb, dbFile] of dbFileMap.entries()) {
        if (isSubPath(dirPath, pathInDb)) {
          if (!diskFileMap.has(pathInDb)) {
            let confirmedMissing = false
            try {
              await fs.promises.access(pathInDb)
            } catch (accessErr: any) {
              if (accessErr?.code === 'ENOENT' || accessErr?.code === 'ENOTDIR') {
                confirmedMissing = true
              } else {
                logger.warn(
                  LogCategory.FILE_WATCHER,
                  `[FileWatcher] 跳过非 ENOENT 删除判定 (${accessErr?.code || 'UNKNOWN'}): ${pathInDb}`
                )
              }
            }
            if (confirmedMissing) {
              await this.handleFileDeleted(workspace.id, dirPath, pathInDb, true)
              deleted++
            }
          }
        }
      }

      // 5. 记录子目录到 workspace_directories 表（确保后续导航进入时能正确查询）
      let dirsAdded = 0
      for (const dirFullPath of diskDirSet) {
        try {
          await databaseService.addDirectory(dirFullPath, workspace.id)
          dirsAdded++
        } catch (e) {
          logger.warn(LogCategory.FILE_WATCHER, `记录子目录失败: ${dirFullPath}`, e)
        }
      }

      // 更新日志信息包含目录数量
      logger.debug(
        LogCategory.FILE_WATCHER,
        `目录同步完成: ${dirPath} (新增:${added}, 更新:${updated}, 删除:${deleted}, 子目录:${dirsAdded})`
      )

      // 系统铁律：分析队列只允许自动删除文件，严禁自动添加文件。
      // 目录同步仅完成数据库元数据入库，绝不自动调用 analysisQueueService.addItems。
      this.notifyDirectoryUpdate(dirPath)
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, `同步目录失败: ${dirPath}`, error)
    } finally {
      this.syncingPaths.delete(dirPath)
    }
  }
  /**
   * 处理文件新增事件
   * @param workspaceId 工作目录ID
   * @param directoryPath 目录路径
   * @param filePath 文件完整路径
   * @param autoWatchEnabled 是否开启了自动监听（可选，若不传则从数据库查询或默认为true）
   */
  /**
   * 原子获取文件处理令牌锁（KD-1）：必须在 handler 首个 await 之前调用，
   * 仅当路径未持锁时写入唯一 symbol 令牌并返回；已持锁则返回 null。
   */
  private acquireFileLock(filePath: string): symbol | null {
    if (this.processingFiles.has(filePath)) {
      return null
    }
    const token = Symbol(filePath)
    this.processingFiles.set(filePath, token)
    return token
  }

  /**
   * 校验令牌归属后释放文件锁，杜绝并发异常路径误删他人持有的锁。
   */
  private releaseFileLock(filePath: string, token: symbol): void {
    if (this.processingFiles.get(filePath) === token) {
      this.processingFiles.delete(filePath)
    }
  }

  private async handleFileAdded(
    workspaceId: number,
    directoryPath: string,
    filePath: string,
    autoWatchEnabled?: boolean,
    skipNotify?: boolean
  ): Promise<void> {
    // KD-1 并发不变量：acquireFileLock 必须在首个 await 之前原子执行，避免动态 import 窗口竞态
    const lockToken = this.acquireFileLock(filePath)
    if (!lockToken) {
      logger.debug(LogCategory.FILE_WATCHER, `文件正在处理中，跳过添加: ${filePath}`)
      return
    }

    try {
      const admissionService = await this.getWorkspaceAdmissionService()
      if (!this.isInitialized) {
        return
      }
      // 【门禁0】四阶单层短路准入检查 (WorkspaceAdmissionService 单一事实源 [M06])
      if (!admissionService.shouldAdmitFile(workspaceId, filePath, false)) {
        return
      }
      // 【防护2】检查文件是否已经在数据库中，避免重复添加
      let existingFile = null
      try {
        existingFile = await databaseService.getFileByPath(filePath)
      } catch (dbError) {
        logger.debug(LogCategory.FILE_WATCHER, `查询文件是否存在时出错: ${filePath}`, dbError)
      }

      if (existingFile) {
        logger.debug(LogCategory.FILE_WATCHER, `文件已存在于数据库，跳过添加: ${filePath}`)
        return
      }

      this.logFileEvent('新增', filePath)

      // P0-2：原 existsSync + statSync 两次磁盘访问合并为单次 statOrNull，消除二者间竞态。
      // 令牌锁已在首个 await 之前通过 acquireFileLock 原子获取。
      const stats = await statOrNull(filePath)
      if (!stats) {
        logger.warn(LogCategory.FILE_WATCHER, `文件不存在: ${filePath}`)
        return
      }
      if (!stats.isFile()) {
        logger.debug(LogCategory.FILE_WATCHER, `跳过非文件: ${filePath}`)
        return
      }

      const fileId = await databaseService.addFileFromPath(
        filePath,
        directoryPath,
        workspaceId,
        true
      )
      logger.debug(
        LogCategory.FILE_WATCHER,
        `文件已添加到数据库: ${filePath}, Fingerprint: ${fileId}`
      )

      // 自动监听日常新增文件加入分析队列：
      // 1. 处于规则变动静默期时，严格静默，绝不入队
      // 2. 工作区必须启用了自动监听 (autoWatchEnabled ?? true)
      // 3. 必须通过当前工作区准入规则判定 (未被排除且符合包含格式)
      const isAutoWatchActive = (autoWatchEnabled ?? true) && !this.isAutoWatchMuted(workspaceId)
      if (isAutoWatchActive) {
        if (!admissionService.shouldAdmitFile(workspaceId, filePath, false)) {
          logger.debug(
            LogCategory.FILE_WATCHER,
            `新增文件未通过准入规则，跳过分析队列: ${filePath}`
          )
        } else {
          const fileRecord = await databaseService.getFileByPath(filePath)
          if (fileRecord && fileRecord.isAnalyzed) {
            logger.debug(LogCategory.FILE_WATCHER, `文件已被分析过，跳过加入分析队列: ${filePath}`)
          } else {
            const fileName = path.basename(filePath)
            const fileExt = path.extname(filePath).toLowerCase()

            // @pitfall: 新增文件传 user_new_file（解除全局暂停但 byUser: false 不击穿配额硬停），修改分支传 internal
            await analysisQueueService.addItems(
              [
                {
                  path: filePath,
                  name: fileName,
                  size: stats.size,
                  type: fileExt || 'unknown'
                }
              ],
              false,
              { intent: 'user_new_file' }
            )

            logger.debug(
              LogCategory.FILE_WATCHER,
              `[自动监听] 实时新增文件已加入分析队列: ${filePath}`
            )
          }
        }
      }

      // 伴生文件乱序重评 (AC-2 / VET-08) + P0-3 异步化 (IO-14)
      // 8 个候选扩展名改用 statOrNull 经 mapLimit(8) 并发探测，按原扩展名顺序回填判定与触发，
      // 消除批量导入时 8 次/主文件的同步 existsSync（§7 目标：8000 → 0）。
      // 不使用目录缓存：TTL 缓存会漏掉乱序到达的伴生文件导致永久不入库（§9 ALT-4 同一拒绝理由）。
      try {
        const policy = admissionService.getEffectivePolicy(workspaceId)
        const fileExt = path.extname(filePath).toLowerCase()
        if (policy.whitelistRules.length > 0 && !policy.companionExtensions.has(fileExt)) {
          const dir = path.dirname(filePath)
          const baseStem = path.basename(filePath, path.extname(filePath))
          const COMPANION_EXTS = ['.xmp', '.lrc', '.edl', '.cue', '.vtt', '.srt', '.ass', '.ssa']
          const candidatePaths = COMPANION_EXTS.map(cExt => path.join(dir, `${baseStem}${cExt}`))
          // mapLimit 按原索引回填结果，判定/触发顺序仍与原扩展名循环完全一致（INV-4 顺序契约）。
          const probes = await mapLimit(candidatePaths, 8, candidatePath =>
            statOrNull(candidatePath)
          )
          for (let i = 0; i < COMPANION_EXTS.length; i += 1) {
            const candidatePath = candidatePaths[i]
            // processingFiles.has 判定时机不变：仍在「探测完成、判定存在之后 / getFileByPath 之前」，
            // 新增 await 未插入 has 与 add 之间（INV-4）。
            if (probes[i] && !this.processingFiles.has(candidatePath)) {
              const existing = await databaseService.getFileByPath(candidatePath)
              if (!existing) {
                void this.handleFileAdded(
                  workspaceId,
                  directoryPath,
                  candidatePath,
                  autoWatchEnabled,
                  true
                )
              }
            }
          }
        }
      } catch (error) {
        // INV-2：禁止静默吞异常，补 logger.warn（原因 + path），控制流不变。
        logger.warn(LogCategory.FILE_WATCHER, `伴生文件探测失败: ${filePath}`, error)
      }

      if (!skipNotify) {
        this.notifyDirectoryUpdate(directoryPath)
      }
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, `处理新增文件失败: ${filePath}`, error)
    } finally {
      this.releaseFileLock(filePath, lockToken)
    }
  }

  private async handleFileChanged(
    workspaceId: number,
    directoryPath: string,
    filePath: string,
    autoWatchEnabled?: boolean,
    skipNotify?: boolean
  ): Promise<void> {
    // KD-1 并发不变量：acquireFileLock 必须在首个 await 之前原子执行
    const lockToken = this.acquireFileLock(filePath)
    if (!lockToken) {
      logger.debug(LogCategory.FILE_WATCHER, `文件正在处理中，跳过修改处理: ${filePath}`)
      return
    }

    try {
      const admissionService = await this.getWorkspaceAdmissionService()
      if (!this.isInitialized) {
        return
      }
      // 【门禁0】四阶单层短路准入检查 (WorkspaceAdmissionService 单一事实源 [M06])
      if (!admissionService.shouldAdmitFile(workspaceId, filePath, false)) {
        return
      }
      this.logFileEvent('修改', filePath)

      // P0-2：原 existsSync + statSync 两次磁盘访问合并为单次 statOrNull，消除二者间竞态。
      // 令牌锁已在首个 await 之前通过 acquireFileLock 原子获取。
      const stats = await statOrNull(filePath)
      if (!stats) {
        logger.warn(LogCategory.FILE_WATCHER, `文件不存在: ${filePath}`)
        return
      }
      if (!stats.isFile()) {
        logger.debug(LogCategory.FILE_WATCHER, `跳过非文件: ${filePath}`)
        return
      }

      await databaseService.updateFileModifiedTime(filePath, stats.mtime)

      const file = await databaseService.getFileByPath(filePath)
      if (!file) {
        logger.warn(LogCategory.FILE_WATCHER, `数据库中未找到文件记录: ${filePath}`)
        return
      }

      // 自动监听日常修改文件重新分析：
      // 1. 处于规则变动静默期时，严格静默，绝不入队
      // 2. 工作区必须启用了自动监听 (autoWatchEnabled ?? true)
      // 3. 必须通过当前工作区准入规则判定 (未被排除且符合包含格式)
      const isAutoWatchActive = (autoWatchEnabled ?? true) && !this.isAutoWatchMuted(workspaceId)
      if (isAutoWatchActive) {
        if (!admissionService.shouldAdmitFile(workspaceId, filePath, false)) {
          logger.debug(LogCategory.FILE_WATCHER, `修改的文件未通过准入规则，跳过分析: ${filePath}`)
        } else {
          const contentHash = await calculateFileFingerprint(filePath)
          if (file.contentHash === contentHash && file.isAnalyzed) {
            logger.debug(LogCategory.FILE_WATCHER, `文件内容无变化，跳过队列分析: ${filePath}`)
          } else {
            const fileName = path.basename(filePath)
            const fileExt = path.extname(filePath).toLowerCase()

            await analysisQueueService.addItems(
              [
                {
                  path: filePath,
                  name: fileName,
                  size: stats.size,
                  type: fileExt || 'unknown'
                }
              ],
              true,
              { intent: 'internal' }
            )

            logger.debug(
              LogCategory.FILE_WATCHER,
              `[自动监听] 实时修改文件已重新加入分析队列: ${filePath}`
            )
          }
        }
      }

      if (!skipNotify) {
        this.notifyDirectoryUpdate(directoryPath)
      }
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, `处理文件修改失败: ${filePath}`, error)
    } finally {
      this.releaseFileLock(filePath, lockToken)
    }
  }

  private async handleFileDeleted(
    workspaceId: number,
    directoryPath: string,
    filePath: string,
    skipNotify?: boolean
  ): Promise<void> {
    // 批量清理工作台等应用内批量删除已同步解绑数据库，跳过 chokidar 冗余 unlink 风暴
    if (isDeletedPathSuppressed(filePath)) {
      return
    }

    const lockToken = this.acquireFileLock(filePath)
    if (!lockToken) {
      logger.debug(LogCategory.FILE_WATCHER, `文件正在处理中，跳过删除处理: ${filePath}`)
      return
    }

    try {
      this.logFileEvent('删除', filePath)

      const file = await databaseService.getFileByPath(filePath)
      if (file) {
        await databaseService.updateFileStatus(file.fileId || file.id, 0)
        logger.debug(LogCategory.FILE_WATCHER, `文件不存在，已更新数据库状态 status=0: ${filePath}`)
      }

      // 伴生文件孤儿解绑重评 (AC-2 / VET-08)
      try {
        const admissionService = await this.getWorkspaceAdmissionService()
        if (!this.isInitialized) {
          return
        }
        const policy = admissionService.getEffectivePolicy(workspaceId)
        const fileExt = path.extname(filePath).toLowerCase()
        if (policy.whitelistRules.length > 0 && !policy.companionExtensions.has(fileExt)) {
          const dir = path.dirname(filePath)
          const baseStem = path.basename(filePath, path.extname(filePath))
          const COMPANION_EXTS = ['.xmp', '.lrc', '.edl', '.cue', '.vtt', '.srt', '.ass', '.ssa']
          for (const cExt of COMPANION_EXTS) {
            const candidatePath = path.join(dir, `${baseStem}${cExt}`)
            const cFile = await databaseService.getFileByPath(candidatePath)
            if (cFile && !admissionService.shouldAdmitFile(workspaceId, candidatePath, false)) {
              await databaseService.updateFileStatus(cFile.fileId || cFile.id, 0)
              logger.debug(
                LogCategory.FILE_WATCHER,
                `主文件已删除，孤儿伴生文件已解绑: ${candidatePath}`
              )
            }
          }
        }
      } catch {
        // 忽略伴生孤儿解绑异常
      }

      if (!skipNotify) {
        this.notifyDirectoryUpdate(directoryPath)
      }
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, `处理文件删除失败: ${filePath}`, error)
    } finally {
      this.releaseFileLock(filePath, lockToken)
    }
  }

  /**
   * 重新加载忽略规则
   */
  async reloadIgnoreRules(): Promise<void> {
    try {
      this.ignoreRules = loadIgnoreRules()
      logger.debug(
        LogCategory.FILE_WATCHER,
        `[文件监听] 已重新加载 ${this.ignoreRules.length} 条忽略规则`
      )
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, '[文件监听] 重新加载忽略规则失败:', error)
    }
  }

  async cleanup(): Promise<void> {
    try {
      logger.debug(LogCategory.FILE_WATCHER, '清理文件监听服务...')

      for (const [workspaceId, watcher] of this.watchers.entries()) {
        await watcher.close()
        logger.debug(LogCategory.FILE_WATCHER, `已关闭监听器: ${workspaceId}`)
      }

      this.watchers.clear()

      for (const timer of this.notificationTimers.values()) {
        clearTimeout(timer)
      }
      this.notificationTimers.clear()

      for (const timer of this.fileEventLogTimers.values()) {
        clearTimeout(timer)
      }
      this.fileEventLogTimers.clear()

      this.workspaceWhitelistCache.clear()
      this.autoWatchMuteUntil.clear()
      this.syncingPaths.clear()
      this.processingFiles.clear()
      this.lastSyncTime.clear()
      this.fileEventLogCounts.clear()
      this.fileEventLogOmitted.clear()
      this.workspaceAdmissionServicePromise = null
      this.isInitialized = false

      logger.debug(LogCategory.FILE_WATCHER, '文件监听服务已清理')
    } catch (error) {
      logger.error(LogCategory.FILE_WATCHER, '清理文件监听服务失败:', error)
      throw error
    }
  }

  getWatcherCount(): number {
    return this.watchers.size
  }

  isWatching(workspaceId: number): boolean {
    return this.watchers.has(workspaceId)
  }
}

export const fileWatcherService = new FileWatcherService()
