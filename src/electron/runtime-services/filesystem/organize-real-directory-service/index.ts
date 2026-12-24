import {
  AIDirectoryStructure,
  ConflictResolutionOptions,
  DirectoryNode,
  FileOperation,
  OrganizeStatistics
} from '@firefly/types/organize-types'
import { FileInfoForAI, SavedVirtualDirectory } from '@firefly/types'
import {
  EXPORT_PHYSICAL_BATCH_SIZE,
  LogCategory,
  logger,
  loadPromptParagraph,
  resolveWorkspaceSwapFileNameDisplay
} from '@firefly/shared'
import { getPlatform } from '@firefly/shared/utils/path'
import { platformAdapter } from '@firefly/electron-llamaIndex-service'

import { i18nScope, t } from '@app/languages'
import Database from 'better-sqlite3'
import { promises as fsp } from 'node:fs'
import path from 'node:path'

import {
  ConflictResolver,
  isSamePhysicalFileBigInt,
  normalizeConflictPathKey
} from './ConflictResolver'
import { DatabaseHelper, LightweightFileItem } from './DatabaseHelper'
export type { LightweightFileItem }
import { FileOperationManager } from './FileOperationManager'

export interface PhysicalExportOptions {
  signal?: AbortSignal
  onProgress?: (progress: {
    completedFiles: number
    totalFiles: number
    movedFiles: number
    failedFiles: number
  }) => void
}

export type PhysicalExportStatistics = OrganizeStatistics & {
  status?: 'completed' | 'cancelled'
  exportedFiles?: number
  remainingFiles?: number
}

const yieldToEventLoop = (): Promise<void> =>
  new Promise(resolve => {
    setImmediate(resolve)
  })

export class OrganizeRealDirectoryService {
  private fileOperationManager: FileOperationManager
  private conflictResolver: ConflictResolver
  private databaseHelper: DatabaseHelper

  constructor(private db: Database.Database) {
    this.fileOperationManager = new FileOperationManager(db)
    this.conflictResolver = new ConflictResolver()
    this.databaseHelper = new DatabaseHelper(db)
  }

  /**
   * INV-8：按工作区串行的纯内存 Promise 链。
   * 折叠键只用于锁分片，不进入 isPathEqual 或 SQL WHERE path。
   */
  private readonly workspaceChains = new Map<string, Promise<void>>()

  private workspaceLockKey(workspaceDirectoryPath: string): string {
    const resolved = path.resolve(workspaceDirectoryPath)
    const platform = getPlatform()
    return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved
  }

  private async runSerializedForWorkspace<T>(
    workspaceDirectoryPath: string,
    task: () => Promise<T>
  ): Promise<T> {
    const key = this.workspaceLockKey(workspaceDirectoryPath)
    const previous = this.workspaceChains.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => {
      release = resolve
    })
    const chained = previous.then(() => current)
    this.workspaceChains.set(key, chained)

    await previous
    try {
      return await task()
    } finally {
      release()
      if (this.workspaceChains.get(key) === chained) this.workspaceChains.delete(key)
    }
  }

  private resolveWorkspaceSwap(workspaceDirectoryPath: string): boolean {
    try {
      const exact = this.db
        .prepare('SELECT workspace_config FROM workspaces WHERE path = ?')
        .get(workspaceDirectoryPath) as { workspace_config?: string | null } | undefined
      if (exact) {
        return resolveWorkspaceSwapFileNameDisplay(exact.workspace_config)
      }
      const targetKey = this.workspaceLockKey(workspaceDirectoryPath)
      const rows = this.db.prepare('SELECT path, workspace_config FROM workspaces').all() as Array<{
        path: string
        workspace_config?: string | null
      }>
      const matched = rows.find(row => this.workspaceLockKey(row.path) === targetKey)
      return resolveWorkspaceSwapFileNameDisplay(matched?.workspace_config)
    } catch (err) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        '[OrganizeRealDirectoryService] 读取工作区 swapFileNameDisplay 失败，回退默认 false:',
        err
      )
      return false
    }
  }

  async exportVirtualDirectoryById(
    virtualDirectoryId: number,
    workspaceDirectoryPath: string,
    options?: PhysicalExportOptions
  ): Promise<PhysicalExportStatistics> {
    return this.runSerializedForWorkspace(workspaceDirectoryPath, async () => {
      const startTime = Date.now()
      const statistics: PhysicalExportStatistics = {
        totalFiles: 0,
        movedFiles: 0,
        failedFiles: 0,
        createdDirectories: 0,
        elapsedTime: 0,
        errors: [],
        status: 'completed',
        exportedFiles: 0,
        remainingFiles: 0
      }

      const files = this.db
        .prepare(
          `
      SELECT
        vdf.file_id as fileId,
        vdf.relative_path as relativePath,
        wf.path as originalPath,
        wf.name as fileName,
        f.smart_name as smartName
      FROM virtual_directory_files vdf
      JOIN workspace_files wf ON vdf.file_id = wf.id
      JOIN files f ON vdf.file_fingerprint = f.file_fingerprint
      WHERE vdf.virtual_directory_id = ?
    `
        )
        .all(virtualDirectoryId) as any[]

      if (files.length === 0) {
        logger.warn(LogCategory.FILE_ORGANIZATION, '虚拟目录无文件可导出', { virtualDirectoryId })
        statistics.elapsedTime = Date.now() - startTime
        return statistics
      }

      statistics.totalFiles = files.length

      logger.info(
        LogCategory.FILE_ORGANIZATION,
        `[A流程-导出真实目录] 开始导出真实目录, 文件总数=${files.length}`
      )

      // 物理整理落盘多归属保护：同一文件若在多个虚拟目录分支下出现，仅对 Top-1 目标路径物理移动
      const seenFileIds = new Set<number>()
      const uniqueFiles: any[] = []
      let duplicateSkipped = 0
      for (const f of files) {
        if (seenFileIds.has(f.fileId)) {
          duplicateSkipped++
          continue
        }
        seenFileIds.add(f.fileId)
        uniqueFiles.push(f)
      }
      if (duplicateSkipped > 0) {
        logger.info(
          LogCategory.FILE_ORGANIZATION,
          `[exportVirtualDirectoryById] 物理整理多归属保护：共跳过 ${duplicateSkipped} 条重复归属路径`
        )
      }

      const swapFileName = this.resolveWorkspaceSwap(workspaceDirectoryPath)
      const fileOperations: FileOperation[] = uniqueFiles.map((file: any) => {
        const originalBasename = file.originalPath ? path.basename(file.originalPath) : undefined
        const realFileName = originalBasename || file.fileName || file.name || `file_${file.fileId}`
        const smartName = file.smartName || realFileName
        const targetFileName = swapFileName ? realFileName : smartName

        let relativePath = file.relativePath
        if (relativePath) {
          const dirName = path.dirname(relativePath)
          relativePath =
            dirName && dirName !== '.' ? path.join(dirName, targetFileName) : targetFileName
        }

        const newPath = relativePath
          ? path.join(workspaceDirectoryPath, relativePath)
          : path.join(workspaceDirectoryPath, targetFileName)

        return {
          fileId: file.fileId,
          oldPath: file.originalPath,
          newPath,
          smartName: targetFileName
        }
      })

      const targetDirs = new Set(fileOperations.map(op => path.dirname(op.newPath)))
      for (const dir of targetDirs) {
        await this.fileOperationManager.ensureDirectoryExists(dir)
        statistics.createdDirectories++
      }

      const conflicts = await this.conflictResolver.detectConflicts(fileOperations)
      if (conflicts.length > 0) {
        // O(N) 平台归一化 Map 查找替代 O(N^2) fileOperations.find
        const opsByTargetKey = new Map<string, FileOperation[]>()
        const reservedKeys = new Set<string>()
        for (const op of fileOperations) {
          const key = normalizeConflictPathKey(op.newPath)
          reservedKeys.add(key)
          let list = opsByTargetKey.get(key)
          if (!list) {
            list = []
            opsByTargetKey.set(key, list)
          }
          list.push(op)
        }
        for (const conflict of conflicts) {
          const key = normalizeConflictPathKey(conflict.targetPath)
          const list = opsByTargetKey.get(key)
          if (!list || list.length === 0) continue
          const matchedIdx = list.findIndex(o => o.oldPath === conflict.newFile.path)
          const op = matchedIdx >= 0 ? list.splice(matchedIdx, 1)[0] : list.pop()!
          op.newPath = await this.conflictResolver.generateNewPath(
            op.newPath,
            'number',
            reservedKeys
          )
        }
      }

      let processedCount = 0
      const batchSize = Math.max(1, EXPORT_PHYSICAL_BATCH_SIZE)

      for (let i = 0; i < fileOperations.length; i += batchSize) {
        if (options?.signal?.aborted) {
          statistics.status = 'cancelled'
          statistics.exportedFiles = statistics.movedFiles
          statistics.remainingFiles = fileOperations.length - processedCount
          statistics.elapsedTime = Date.now() - startTime
          return statistics
        }

        const batch = fileOperations.slice(i, i + batchSize)
        for (const op of batch) {
          if (options?.signal?.aborted) {
            statistics.status = 'cancelled'
            statistics.exportedFiles = statistics.movedFiles
            statistics.remainingFiles = fileOperations.length - processedCount
            statistics.elapsedTime = Date.now() - startTime
            return statistics
          }

          try {
            const res = await this.fileOperationManager.organizeFileWithHardlinks(op)
            if (res.success) {
              statistics.movedFiles++
            } else if (
              res.error?.includes('EEXIST') &&
              (await isSamePhysicalFileBigInt(op.oldPath, op.newPath))
            ) {
              // 重跑 EEXIST 且 bigint dev+ino 一致（ino !== 0n）时幂等跳过
              statistics.movedFiles++
            } else {
              statistics.failedFiles++
              statistics.errors.push({ filePath: op.oldPath, error: res.error || '未知错误' })
            }
          } catch (e: any) {
            if (e?.code === 'EEXIST' && (await isSamePhysicalFileBigInt(op.oldPath, op.newPath))) {
              statistics.movedFiles++
            } else {
              statistics.failedFiles++
              statistics.errors.push({ filePath: op.oldPath, error: e.message })
            }
          }
          processedCount++
        }

        options?.onProgress?.({
          completedFiles: processedCount,
          totalFiles: fileOperations.length,
          movedFiles: statistics.movedFiles,
          failedFiles: statistics.failedFiles
        })

        if (i + batchSize < fileOperations.length) {
          await yieldToEventLoop()
        }
      }

      statistics.exportedFiles = statistics.movedFiles
      statistics.remainingFiles = 0
      statistics.elapsedTime = Date.now() - startTime
      return statistics
    })
  }

  async organizeByVirtualDirectory(
    workspaceDirectoryPath: string,
    savedDirectories: SavedVirtualDirectory[],
    options?: PhysicalExportOptions
  ): Promise<PhysicalExportStatistics> {
    return this.runSerializedForWorkspace(workspaceDirectoryPath, async () => {
      const startTime = Date.now()
      const overallStatistics: PhysicalExportStatistics = {
        totalFiles: 0,
        movedFiles: 0,
        failedFiles: 0,
        createdDirectories: 0,
        elapsedTime: 0,
        errors: [],
        status: 'completed',
        exportedFiles: 0,
        remainingFiles: 0
      }

      const batchedFilesMap = await this.databaseHelper.getBatchedVirtualDirectoryFiles(
        workspaceDirectoryPath,
        savedDirectories
      )

      const totalPlannedFiles = savedDirectories.reduce(
        (acc, d) => acc + (batchedFilesMap.get(d.id)?.length || 0),
        0
      )
      let processedCount = 0
      const batchSize = Math.max(1, EXPORT_PHYSICAL_BATCH_SIZE)

      for (const virtualDir of savedDirectories) {
        const singleDirStats = { total: 0, success: 0, failed: 0 }
        const files = batchedFilesMap.get(virtualDir.id) || []

        if (files.length === 0) {
          continue
        }

        singleDirStats.total = files.length
        overallStatistics.totalFiles += files.length
        const targetDirPath = this.buildVirtualDirectoryPath(workspaceDirectoryPath, virtualDir)
        await this.fileOperationManager.ensureDirectoryExists(targetDirPath)
        overallStatistics.createdDirectories++

        const swapFileName = this.resolveWorkspaceSwap(workspaceDirectoryPath)
        const fileOperations: FileOperation[] = files.map(file => {
          const targetFileName =
            (swapFileName ? file.name || file.smartName : file.smartName || file.name) ||
            `file_${file.id}`
          return {
            fileId: file.id,
            oldPath: file.path,
            newPath: path.join(targetDirPath, targetFileName),
            smartName: targetFileName
          }
        })

        const conflicts = await this.conflictResolver.detectConflicts(fileOperations)
        if (conflicts.length > 0) {
          const opsByTargetKey = new Map<string, FileOperation[]>()
          const reservedKeys = new Set<string>()
          for (const op of fileOperations) {
            const key = normalizeConflictPathKey(op.newPath)
            reservedKeys.add(key)
            let list = opsByTargetKey.get(key)
            if (!list) {
              list = []
              opsByTargetKey.set(key, list)
            }
            list.push(op)
          }
          for (const conflict of conflicts) {
            const key = normalizeConflictPathKey(conflict.targetPath)
            const list = opsByTargetKey.get(key)
            if (!list || list.length === 0) continue
            const matchedIdx = list.findIndex(o => o.oldPath === conflict.newFile.path)
            const op = matchedIdx >= 0 ? list.splice(matchedIdx, 1)[0] : list.pop()!
            op.newPath = await this.conflictResolver.generateNewPath(
              op.newPath,
              'number',
              reservedKeys
            )
          }
        }

        for (let i = 0; i < fileOperations.length; i += batchSize) {
          if (options?.signal?.aborted) {
            overallStatistics.movedFiles += singleDirStats.success
            overallStatistics.failedFiles += singleDirStats.failed
            overallStatistics.status = 'cancelled'
            overallStatistics.exportedFiles = overallStatistics.movedFiles
            overallStatistics.remainingFiles = Math.max(0, totalPlannedFiles - processedCount)
            overallStatistics.elapsedTime = Date.now() - startTime
            return overallStatistics
          }

          const batch = fileOperations.slice(i, i + batchSize)
          for (const op of batch) {
            if (options?.signal?.aborted) {
              overallStatistics.movedFiles += singleDirStats.success
              overallStatistics.failedFiles += singleDirStats.failed
              overallStatistics.status = 'cancelled'
              overallStatistics.exportedFiles = overallStatistics.movedFiles
              overallStatistics.remainingFiles = Math.max(0, totalPlannedFiles - processedCount)
              overallStatistics.elapsedTime = Date.now() - startTime
              return overallStatistics
            }
            try {
              const res = await this.fileOperationManager.organizeFileWithHardlinks(op)
              if (res.success) singleDirStats.success++
              else if (
                res.error?.includes('EEXIST') &&
                (await isSamePhysicalFileBigInt(op.oldPath, op.newPath))
              ) {
                singleDirStats.success++
              } else {
                singleDirStats.failed++
                overallStatistics.errors.push({
                  filePath: op.oldPath,
                  error: res.error || '未知错误'
                })
              }
            } catch (e: any) {
              if (
                e?.code === 'EEXIST' &&
                (await isSamePhysicalFileBigInt(op.oldPath, op.newPath))
              ) {
                singleDirStats.success++
              } else {
                singleDirStats.failed++
                overallStatistics.errors.push({ filePath: op.oldPath, error: e.message })
              }
            }
            processedCount++
          }

          options?.onProgress?.({
            completedFiles: processedCount,
            totalFiles: totalPlannedFiles,
            movedFiles: overallStatistics.movedFiles + singleDirStats.success,
            failedFiles: overallStatistics.failedFiles + singleDirStats.failed
          })

          if (i + batchSize < fileOperations.length) {
            await yieldToEventLoop()
          }
        }

        overallStatistics.movedFiles += singleDirStats.success
        overallStatistics.failedFiles += singleDirStats.failed
      }
      overallStatistics.exportedFiles = overallStatistics.movedFiles
      overallStatistics.remainingFiles = 0
      overallStatistics.elapsedTime = Date.now() - startTime
      return overallStatistics
    })
  }

  private buildVirtualDirectoryPath(
    workspaceDirectoryPath: string,
    virtualDir: SavedVirtualDirectory
  ): string {
    const tags = virtualDir.filter?.selectedTags || []
    if (tags.length > 0) {
      return path.join(workspaceDirectoryPath, ...tags.map(t => t.tagValue))
    }
    return path.join(workspaceDirectoryPath, virtualDir.name)
  }

  /**
   * 轻量构建整理提示词模板（供外部 API / Skill 查询）
   */
  async buildOrganizePrompts(
    _workspaceDirectoryPath: string,
    userInstruction: string = ''
  ): Promise<{ systemPrompt: string; userPrompt: string }> {
    const lang = i18nScope.activeLanguage || 'zh-CN'
    const systemPrompt = (await loadPromptParagraph('real-dir-organize-system', lang)) || ''
    const defaultUserPrompt =
      (await loadPromptParagraph('real-dir-organize-default-user-prompt', lang)) || ''
    return {
      systemPrompt,
      userPrompt: userInstruction || defaultUserPrompt
    }
  }

  /**
   * 极速轻量查询工作区已分析文件
   */
  async getLightweightWorkspaceFiles(
    workspaceDirectoryPathOrId: string | number,
    selectedFileIds?: number[],
    limit?: number
  ): Promise<LightweightFileItem[]> {
    return this.databaseHelper.getLightweightWorkspaceFiles(
      workspaceDirectoryPathOrId,
      selectedFileIds,
      limit
    )
  }

  /**
   * 极速统计工作区已分析文件总数
   */
  getWorkspaceAnalyzedFileCount(workspaceDirectoryPathOrId: string | number): number {
    return this.databaseHelper.getWorkspaceAnalyzedFileCount(workspaceDirectoryPathOrId)
  }

  async resolveConflicts(
    ops: FileOperation[],
    conflicts: any[],
    res: ConflictResolutionOptions
  ): Promise<FileOperation[]> {
    return this.conflictResolver.resolveConflicts(ops, conflicts, res, p =>
      this.fileOperationManager.createBackup(p)
    )
  }

  async openOrganizedDirectory(p: string): Promise<void> {
    await platformAdapter.openPath(p)
  }

  async exportErrorLog(s: OrganizeStatistics, out: string): Promise<void> {
    await fsp.writeFile(out, JSON.stringify(s, null, 2))
  }

  async getSavedVirtualDirectories(p: string): Promise<SavedVirtualDirectory[]> {
    return this.databaseHelper.getSavedVirtualDirectories(p)
  }

  async deleteAllVirtualDirectories(p: string): Promise<void> {
    const virtualDirRoot = path.join(p, '.VirtualDirectory')
    await fsp.rm(virtualDirRoot, { recursive: true, force: true })
    // [Issue 04 Step 2] 退役死表 analyzed_directories，统一走创世基线 virtual_directories。
    this.db
      .prepare(
        'DELETE FROM virtual_directories WHERE workspace_id = (SELECT workspace_id FROM workspaces WHERE path = ?)'
      )
      .run(p)
  }

  async getOrganizePreview(
    p: string,
    dirs: SavedVirtualDirectory[]
  ): Promise<{ fileCount: number; directoryStructure: DirectoryNode[] }> {
    const batched = await this.databaseHelper.getBatchedVirtualDirectoryFiles(p, dirs)
    let count = 0
    const structure: DirectoryNode[] = []
    for (const d of dirs) {
      const files = batched.get(d.id) || []
      structure.push({
        name: d.name,
        parent: '',
        files: files.map(f => f.smartName || f.name),
        fileCount: files.length
      })
      count += files.length
    }
    return { fileCount: count, directoryStructure: structure }
  }
}
