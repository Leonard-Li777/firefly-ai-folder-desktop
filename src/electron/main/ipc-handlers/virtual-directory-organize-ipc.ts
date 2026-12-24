import { ipcMain } from 'electron'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { DEFAULT_ORGANIZE_CAPACITY_LIMIT, logger, LogCategory } from '@firefly/shared'
import { userTierService } from '../../runtime-services/user-tier/user-tier-service'
import { databaseService } from '../../runtime-services/database/database-service'
import {
  upsertUserClusterOverride,
  type UserClusterOverrideType
} from '../../runtime-services/filesystem/virtual-directory-service/pan-cluster-persistence'
import { clearPanDimensionClusterCache } from '../../runtime-services/filesystem/virtual-directory-service/tag-tree-query-dimension-tree'
import { t } from '@app/languages'
import { virtualDirectoryService, organizeRealDirectoryService } from '../state'
import type { SelectedTag } from '@firefly/types'
import {
  IdentityMatchService,
  type MatchPerspectivesRequest,
  type CalculateFilePathsCosineRequest
} from '@firefly/core-engine'
import { organizeVectorMatchOrchestrator } from '../../runtime-services/filesystem/organize-vector-match-orchestrator'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import {
  yieldToEventLoop,
  buildAggregateCanonicalVector,
  buildExtensionCounts
} from './virtual-directory-export-helpers'
import type {
  SmartClusteringFailureReason,
  SmartClusteringJitProgress
} from '@pro/smart-clustering/smart-clustering-orchestrator'

/**
 * 将智能聚类失败原因映射为面向终端用户的零黑话大白话摘要（Spec §3.5 / AGENTS.md §2.16）
 */
function resolveSmartClusterFailureSummary(
  failureReason: SmartClusteringFailureReason,
  jitProgress?: SmartClusteringJitProgress
): string {
  switch (failureReason) {
    case 'jit_partial_timeout':
      if (jitProgress) {
        return t(
          '已完成前 {completed}/{total} 个文件的准备工作，点击下方按钮将接着剩余 {remaining} 个文件继续整理，无需从头等待。',
          jitProgress
        )
      }
      return t('本批文件较多，尚未全部整理完，点击「继续生成」可接着上批进度继续。')
    case 'client_timeout':
      return t('已完成的部分准备工作已临时保留，点击「继续生成」可接着上批进度继续。')
    case 'insufficient_files':
      return t(
        '当前已分析的文件数量不足，暂无法自动分组，请先等待文件分析完成或增加勾选文件后再试。'
      )
    case 'engine_error':
    default:
      return t('智能整理服务暂时忙碌，请稍后点击重新生成。')
  }
}

/**
 * 注册已分析目录（`analyzed-directory/*`）相关 IPC 处理器（萤核千寻 search_free 与完整版共用）。
 */
export function registerAnalyzedDirectoryIpc() {
  // 已分析目录相关 (原虚拟目录)
  ipcMain.handle(
    'analyzed-directory/get-dimension-groups',
    async (
      event,
      options?:
        | {
            workspaceDirectoryPath?: string
            workspaceId?: number | string
            language?: string
            excludeExtensionDimension?: boolean
            removeEmptyTags?: boolean
            virtualDirectoryId?: number
            selectedTags?: SelectedTag[]
            unionMode?: 'union' | 'intersection'
            includeAllPresetTags?: boolean
            forceRefresh?: boolean
            allowStaleSnapshot?: boolean
            deferPanClustering?: boolean
          }
        | string
    ) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      // 兼容旧的 string 参数
      const opts = typeof options === 'string' ? { workspaceDirectoryPath: options } : options || {}
      const currentLanguage =
        opts.language ||
        ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
        'zh-CN'
      return await virtualDirectoryService.getDimensionGroups({
        workspaceDirectoryPath: opts.workspaceDirectoryPath,
        workspaceId: opts.workspaceId,
        language: currentLanguage,
        excludeExtensionDimension: opts.excludeExtensionDimension,
        removeEmptyTags: opts.removeEmptyTags,
        virtualDirectoryId: opts.virtualDirectoryId,
        selectedTags: opts.selectedTags,
        unionMode: opts.unionMode,
        includeAllPresetTags: opts.includeAllPresetTags,
        forceRefresh: opts.forceRefresh,
        allowStaleSnapshot: opts.allowStaleSnapshot,
        deferPanClustering: opts.deferPanClustering
      })
    }
  )

  // Phase 3：泛维度聚类用户显式微调覆盖（重命名 / 固定 / 拆分 / 移动成员）
  ipcMain.handle(
    'analyzed-directory/apply-pan-cluster-override',
    async (
      _event,
      params: {
        workspaceId: string | number
        rootGroupCode: string
        overrideType: UserClusterOverrideType
        targetClusterId: string
        payload?: {
          newName?: string
          pinnedMemberKeys?: string[]
          pinnedDisplayName?: string
          pinnedMediaDomain?: string
          memberKey?: string
          destinationClusterId?: string
          destinationDisplayName?: string
        }
      }
    ) => {
      const db = (databaseService as any)?.getDb?.() ?? (databaseService as any)?.db
      if (!db || !params?.rootGroupCode || !params?.targetClusterId || !params?.overrideType) {
        return { success: false }
      }
      const wsKey = String(params.workspaceId ?? 'default')
      const overrideId = `${params.overrideType}::${params.targetClusterId}::${params.payload?.memberKey ?? 'group'}`
      const ok = upsertUserClusterOverride(db, {
        workspaceId: wsKey,
        rootGroupCode: params.rootGroupCode,
        overrideId,
        overrideType: params.overrideType,
        targetClusterId: params.targetClusterId,
        payload: params.payload || {}
      })
      if (ok) {
        clearPanDimensionClusterCache()
        ;(virtualDirectoryService as any)?.invalidateDimensionGroupsCache?.()
      }
      return { success: ok, overrideId }
    }
  )

  ipcMain.handle('analyzed-directory/get-filtered-files', async (event, params: any) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.getFilteredFiles(params)
  })

  ipcMain.handle('analyzed-directory/get-filtered-files-paged', async (event, params: any) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.getFilteredFilesPaged(params)
  })
  ipcMain.handle(
    'analyzed-directory/save-directory',
    async (event, directory: any, workspaceDirectoryPath?: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.saveDirectory(directory, workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'analyzed-directory/batch-save-directories',
    async (event, directories: any[], workspaceDirectoryPath: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.batchSaveDirectories(directories, workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'analyzed-directory/get-saved-directories',
    async (event, workspaceDirectoryPath?: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.getSavedDirectories(workspaceDirectoryPath || '')
    }
  )

  ipcMain.handle(
    'analyzed-directory/delete-directory',
    async (event, id: string, workspaceDirectoryPath?: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.deleteDirectory(id)
    }
  )
  ipcMain.handle(
    'analyzed-directory/rename-directory',
    async (event, id: string, newName: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.renameDirectory(id, newName)
    }
  )
  ipcMain.handle('analyzed-directory/is-first', async (event, workspaceDirectoryPath?: string) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.isFirstVirtualDirectory(workspaceDirectoryPath || '')
  })
  ipcMain.handle('analyzed-directory/cleanup', async (event, workspaceDirectoryPath: string) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.cleanupVirtualDirectory(workspaceDirectoryPath)
  })
  ipcMain.handle(
    'analyzed-directory/get-analyzed-files-count',
    async (event, workspaceDirectoryPath?: string) => {
      if (!databaseService.tryEnsureInitialized()) return 0
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.getAnalyzedFilesCount(workspaceDirectoryPath)
    }
  )
  ipcMain.handle('analyzed-directory/get-private-analyzed-files-count', async () => {
    if (!databaseService.tryEnsureInitialized()) return 0
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.getAnalyzedFilesCount()
  })
  ipcMain.handle('analyzed-directory/find-first-hardlink', async (event, filePath: string) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    const workspaceDir = await databaseService.getCurrentWorkspaceDirectory()
    const workspacePath = workspaceDir?.path
    if (!workspacePath) throw new Error(t('未设置工作目录'))
    return await virtualDirectoryService.findFirstHardlink(filePath, workspacePath)
  })
}

/**
 * 注册已分析目录（`analyzed-directory/*`）与真实目录整理（`organize-real-directory/*`）相关 IPC 处理器。
 */
export function registerVirtualDirectoryOrganizeIpc() {
  registerAnalyzedDirectoryIpc()

  // 整理真实目录相关
  ipcMain.handle(
    'organize-real-directory/export-by-vd-id',
    async (
      event,
      params: {
        virtualDirectoryId: number
        workspaceDirectoryPath: string
        virtualDirectoryName: string
      }
    ) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))

      const profile = await userTierService.getProfile()
      const exportCost = (profile.computed_limits?.export_rdir_cost as number) ?? 0
      if (exportCost > 0) {
        const spendResult = await userTierService.spendFirecores(exportCost, 'spend_export_rdir', {
          reference_type: 'virtual_directory',
          reference_id: String(params.virtualDirectoryId),
          virtualDirectoryName: params.virtualDirectoryName,
          virtualDirectoryId: params.virtualDirectoryId,
          workspaceDirectoryPath: params.workspaceDirectoryPath
        })
        if (!spendResult.success) {
          return { success: false, message: spendResult.message || t('萤火不足') }
        }
      }

      const exportResult = await organizeRealDirectoryService.exportVirtualDirectoryById(
        params.virtualDirectoryId,
        params.workspaceDirectoryPath
      )
      return { success: true, statistics: exportResult }
    }
  )
  ipcMain.handle(
    'organize-real-directory/by-virtual-directory',
    async (
      event,
      params: {
        workspaceDirectoryPath: string
        savedDirectories: Array<{ id: string; name: string; filter?: any }>
      }
    ) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))

      const profile = await userTierService.getProfile()
      const unitCost = (profile.computed_limits?.export_rdir_cost as number) ?? 0
      if (unitCost > 0) {
        const count = params.savedDirectories?.length || 1
        const totalCost = unitCost * count
        const vdIds = (params.savedDirectories || []).map((d: any) => d.id).join(',')
        const vdName = params.savedDirectories?.[0]?.name || ''
        const spendResult = await userTierService.spendFirecores(totalCost, 'spend_export_rdir', {
          reference_type: 'virtual_directory',
          reference_id: vdIds,
          virtualDirectoryName: vdName,
          virtualDirectoryIds: vdIds,
          workspaceDirectoryPath: params.workspaceDirectoryPath
        })
        if (!spendResult.success) {
          return { success: false, message: spendResult.message || t('萤火不足') }
        }
      }

      return await organizeRealDirectoryService.organizeByVirtualDirectory(
        params.workspaceDirectoryPath,
        params.savedDirectories as any
      )
    }
  )
  ipcMain.handle('organize-real-directory/get-preview', async (event, params: any) => {
    if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
    return await organizeRealDirectoryService.getOrganizePreview(
      params.workspaceDirectoryPath,
      params.savedDirectories
    )
  })
  ipcMain.handle('organize-real-directory/open-directory', async (event, directoryPath: string) => {
    if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
    return await organizeRealDirectoryService.openOrganizedDirectory(directoryPath)
  })
  ipcMain.handle(
    'organize-real-directory/delete-all-virtual-directories',
    async (event, workspaceDirectoryPath: string) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.deleteAllVirtualDirectories(workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'organize-real-directory/get-saved-virtual-directories',
    async (event, workspaceDirectoryPath: string) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.getSavedVirtualDirectories(workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'organize-real-directory/get-analyzed-files',
    async (event, workspaceDirectoryPath: string, selectedFileIds?: number[]) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.getLightweightWorkspaceFiles(
        workspaceDirectoryPath,
        selectedFileIds
      )
    }
  )

  ipcMain.handle(
    'organize-real-directory/get-lightweight-files',
    async (event, workspaceDirectoryPath: string, selectedFileIds?: number[], limit?: number) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.getLightweightWorkspaceFiles(
        workspaceDirectoryPath,
        selectedFileIds,
        limit
      )
    }
  )

  ipcMain.handle(
    'organize-real-directory/get-analyzed-count',
    async (event, workspaceDirectoryPath: string) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(workspaceDirectoryPath)
    }
  )

  /** 整理会话文件特征池化缓存 (避免搜索交互时反复扫 SQLite，容量 10 条工作区记录) */
  const fileTagsSessionCache = new Map<
    string,
    Record<number, Array<{ code: string; weight: number }>>
  >()

  ipcMain.handle(
    'organize-real-directory/match-perspectives-and-structures',
    async (event, request: MatchPerspectivesRequest) => {
      const rawProfile = ConfigOrchestrator.getInstance().getValue<string>('AI_EMBEDDING_PROFILE')
      const activeProfile: 'bekko_384' | 'gemma_512' =
        request.aiProfile || (rawProfile === 'gemma_unified' ? 'gemma_512' : 'bekko_384')

      let fileTags: Record<number, Array<{ code: string; weight: number }>> | undefined =
        request.injectedFileTags as
          | Record<number, Array<{ code: string; weight: number }>>
          | undefined
      // 缓存键必须覆盖全量 fileId：旧键只取「数量 + 首 + 尾」，用户在中段替换文件时
      // 键完全不变，会直接命中上一批的标签，表现为「推荐批次与当前待整理文件不匹配」。
      let fileIdFingerprint = ''
      if (request.fileIds && request.fileIds.length > 0) {
        let hash = 0x811c9dc5
        for (const id of request.fileIds) {
          hash ^= id & 0xffffffff
          hash = Math.imul(hash, 0x01000193) >>> 0
        }
        fileIdFingerprint = `${request.fileIds.length}:${hash.toString(16)}`
      }
      const cacheKey = fileIdFingerprint ? `${request.workspaceId || 0}:${fileIdFingerprint}` : ''

      if (!fileTags && cacheKey && fileTagsSessionCache.has(cacheKey)) {
        fileTags = fileTagsSessionCache.get(cacheKey)
      } else if (!fileTags && request.fileIds && request.fileIds.length > 0) {
        fileTags = {}
        try {
          const db = databaseService.db
          if (db) {
            const chunkSize = 500
            for (let i = 0; i < request.fileIds.length; i += chunkSize) {
              const chunk = request.fileIds.slice(i, i + chunkSize)
              const placeholders = chunk.map(() => '?').join(',')
              const rows = db
                .prepare(
                  `
                SELECT
                  wf.id AS file_id,
                  ftr.tag_code AS code,
                  ftr.confidence AS weight
                FROM file_tag_relations ftr
                INNER JOIN workspace_files wf ON ftr.file_fingerprint = wf.file_fingerprint
                WHERE wf.id IN (${placeholders})
              `
                )
                .all(...chunk) as Array<{
                file_id: number
                code: string
                weight: number | null
              }>

              for (const row of rows) {
                if (!fileTags[row.file_id]) {
                  fileTags[row.file_id] = []
                }
                fileTags[row.file_id].push({
                  code: row.code,
                  weight: typeof row.weight === 'number' ? row.weight : 1.0
                })
              }
              if (i + chunkSize < request.fileIds.length) {
                await yieldToEventLoop()
              }
            }
            if (cacheKey) {
              if (fileTagsSessionCache.size >= 10) {
                const firstKey = fileTagsSessionCache.keys().next().value
                if (firstKey) fileTagsSessionCache.delete(firstKey)
              }
              fileTagsSessionCache.set(cacheKey, fileTags)
            }
          }
        } catch (err) {
          logger.warn(LogCategory.FILE_ORGANIZATION, '[IPC] 获取文件受控标签失败，降级为空:', err)
        }
      }

      const matchService = IdentityMatchService.getInstance()
      // 文件语义向量通道：读 `files.canonical_text`（分析期已拼好的匹配串），
      // 经与烘焙脚本严格同算法的确定性语义投影生成聚合向量。
      // 维度跟当前 Profile 严格一致（classic_light/bekko -> 384，gemma_unified -> 512），
      // 两套引擎各有独立的烘焙向量矩阵，禁止跨维度复用。
      const fileVector = await buildAggregateCanonicalVector(
        request.fileIds,
        activeProfile === 'gemma_512' ? 512 : 384
      )
      const extensionCounts = await buildExtensionCounts(request.fileIds)
      return await matchService.matchPerspectivesAndStructures({
        ...request,
        aiProfile: activeProfile,
        injectedFileTags: fileTags,
        injectedFileVector: fileVector,
        injectedExtensionCounts: extensionCounts
      })
    }
  )

  ipcMain.handle(
    'organize-real-directory/calculate-file-paths-cosine',
    async (event, request: CalculateFilePathsCosineRequest & { force?: boolean }) => {
      // 整理容量：记录大文件数日志，遵从用户选择权继续执行余弦打分计算（不硬阻断用户）
      let candidateCount = request.fileIds?.length
      if (candidateCount === undefined && request.workspaceId && organizeRealDirectoryService) {
        candidateCount = organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(
          request.workspaceId
        )
      }
      const capacityLimit =
        ConfigOrchestrator.getInstance().getValue<number>('ORGANIZE_CAPACITY_LIMIT') ??
        DEFAULT_ORGANIZE_CAPACITY_LIMIT
      if (candidateCount !== undefined && candidateCount > capacityLimit) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          '[IPC] calculate-file-paths-cosine: 待计算文件数超出推荐上限，遵从用户选择继续执行余弦打分',
          {
            candidateCount,
            limit: capacityLimit,
            force: request.force
          }
        )
      }

      return analysisQueueService.withComputeYieldLease('calculate-file-paths-cosine', () =>
        organizeVectorMatchOrchestrator.execute(request, (currentStep, totalSteps, message) => {
          try {
            event.sender.send('virtual-directory/reorganize-progress', {
              currentStep,
              totalSteps,
              message
            })
          } catch {
            /* webContents 可能已销毁，安全忽略 */
          }
        })
      )
    }
  )

  ipcMain.handle(
    'organize-real-directory/smart-cluster-hac',
    async (
      event,
      params: {
        workspaceId?: number
        workspaceDirectoryPath?: string
        fileIds?: number[]
        prompt?: string
        distanceThreshold?: number
        maxLeafSize?: number
        maxDepth?: number
        maxRootDirectories?: number
        maxSubdirectories?: number
        similarityThreshold?: number
        clusteringMode?: 'precise' | 'balanced' | 'complete'
        constraints?: {
          mustLink: Array<[string, string]>
          cannotLink: Array<[string, string]>
        }
        force?: boolean
      }
    ) => {
      const startTime = Date.now()
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))

      let wsId = params.workspaceId
      if (!wsId && params.workspaceDirectoryPath) {
        const ws = await databaseService.findRootWorkspaceDirectory(params.workspaceDirectoryPath)
        if (ws) wsId = ws.id
      }

      if (!wsId) {
        return {
          success: false,
          summary: t('缺少工作区 ID'),
          directories: [],
          durationMs: 0
        }
      }

      // 整理容量：记录大文件数日志，遵从用户选择权继续执行智能聚类（不硬阻断用户）
      let fileCount = params.fileIds?.length
      if (fileCount === undefined && organizeRealDirectoryService) {
        fileCount = organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(wsId)
      }
      const capacityLimit =
        ConfigOrchestrator.getInstance().getValue<number>('ORGANIZE_CAPACITY_LIMIT') ??
        DEFAULT_ORGANIZE_CAPACITY_LIMIT
      if (fileCount !== undefined && fileCount > capacityLimit) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          '[IPC] smart-cluster-hac: 待整理文件数超出推荐上限，遵从用户选择继续执行智能聚类',
          {
            wsId,
            fileCount,
            limit: capacityLimit,
            force: params.force
          }
        )
      }

      const outcome = await analysisQueueService.withComputeYieldLease('smart-cluster-hac', () =>
        virtualDirectoryService.generateHACClusterSchemeWithMeta(
          wsId,
          params.fileIds,
          params.prompt,
          {
            distanceThreshold: params.distanceThreshold,
            maxLeafSize: params.maxLeafSize,
            maxDepth: params.maxDepth,
            maxRootDirectories: params.maxRootDirectories,
            maxSubdirectories: params.maxSubdirectories,
            similarityThreshold: params.similarityThreshold,
            clusteringMode: params.clusteringMode,
            constraints: params.constraints
          }
        )
      )

      if (!outcome || !outcome.ok) {
        const failureReason: SmartClusteringFailureReason =
          outcome && !outcome.ok ? outcome.failureReason : 'engine_error'
        const resumable = outcome && !outcome.ok ? Boolean(outcome.resumable) : false
        const jitProgress = outcome && !outcome.ok ? outcome.jitProgress : undefined
        return {
          success: false,
          summary: resolveSmartClusterFailureSummary(failureReason, jitProgress),
          failureReason,
          resumable,
          jitProgress,
          directories: [],
          durationMs: Date.now() - startTime
        }
      }

      const scheme = outcome.scheme
      return {
        success: true,
        summary: scheme.summary,
        directories: scheme.directories || [],
        intentConfig: (scheme as any).intentConfig ?? null,
        durationMs: Date.now() - startTime
      }
    }
  )

  // V3 §4.2：两段式可选一键 AI 润色目录名（严格纯重命名，骨架 < 4KB，后置安全清洗）
  ipcMain.handle(
    'organize-real-directory/polish-cluster-names',
    async (
      _event,
      params: {
        directories: Array<{
          id: string
          parentId: string
          currentName: string
          fileCount: number
          topKeywords?: string[]
          sampleFileNames?: string[]
        }>
        prompt?: string
        excludedDirIds?: string[]
      }
    ) => {
      return analysisQueueService.withComputeYieldLease('polish-cluster-names', async () => {
        const { polishClusterDirectoryNames } =
          await import('@pro/smart-clustering/cluster-name-polisher')
        return polishClusterDirectoryNames({
          directories: params?.directories || [],
          prompt: params?.prompt,
          excludedDirIds: params?.excludedDirIds || []
        })
      })
    }
  )
}
