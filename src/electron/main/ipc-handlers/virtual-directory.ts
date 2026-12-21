import { ipcMain } from 'electron'
import fs from 'fs-extra'
import path from 'node:path'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { logger, LogCategory, sanitizeDirectoryName, HAC_FEATURE_FLAGS } from '@firefly/shared'
import { userTierService } from '../../runtime-services/user-tier/user-tier-service'
import { databaseService } from '../../runtime-services/database/database-service'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import { t } from '@app/languages'
import {
  virtualDirectoryService,
  organizeRealDirectoryService,
  globalLlamaIndexService
} from '../state'
import { loadPromptParagraph } from '@firefly/core-engine'
import { VIRTUAL_DIRECTORY_ROOT } from '../../runtime-services/filesystem/virtual-directory-service/utils'
import { exportTreeToDirectory, moveTreeToDirectory } from './virtual-directory-export-helpers'
import { registerVirtualDirectoryReorganizeIpc } from './virtual-directory-reorganize-ipc'
import { registerVirtualDirectoryOrganizeIpc } from './virtual-directory-organize-ipc'
import { registerVirtualDirectoryContextAndBatchIpc } from './virtual-directory-context-and-batch-ipc'

export function registerVirtualDirectoryIPCHandlers() {
  ipcMain.handle(
    'virtual-directory/list',
    async (event, workspaceIdOrPath: number | string, options?: { includeDrafts?: boolean }) => {
      return await virtualDirectoryService.list(workspaceIdOrPath, options)
    }
  )

  ipcMain.handle('virtual-directory/get', async (event, id: number) => {
    return await virtualDirectoryService.get(id)
  })
  ipcMain.handle(
    'virtual-directory/create-from-strategy',
    async (
      event,
      workspaceId: number,
      name: string,
      strategy: string,
      source: any,
      icon?: string,
      perspective?: string,
      rationale?: string
    ) => {
      return await virtualDirectoryService.createFromStrategy(
        workspaceId,
        name,
        strategy,
        source,
        icon,
        perspective,
        rationale
      )
    }
  )
  ipcMain.handle('virtual-directory/update-meta', async (event, id: number, meta: any) => {
    return await virtualDirectoryService.updateMeta(id, meta)
  })
  ipcMain.handle('virtual-directory/delete', async (event, id: number, options: any) => {
    const res = await virtualDirectoryService.delete(id, options)
    try {
      await userTierService.removeVDirEntitlement(id)
    } catch (e) {
      logger.error(LogCategory.MAIN, `[IPC] 级联清理虚拟目录 ${id} 授权失败:`, e)
    }
    return res
  })
  ipcMain.handle('virtual-directory/rename', async (event, id: number, newName: string) => {
    // 过滤目录名中的非法字符，防止文件系统错误
    const safeName = sanitizeDirectoryName(newName)
    return await virtualDirectoryService.rename(id, safeName)
  })
  ipcMain.handle(
    'virtual-directory/replace-files',
    async (event, virtualDirectoryId: number, files: any[]) => {
      return await virtualDirectoryService.replaceFiles(virtualDirectoryId, files)
    }
  )
  ipcMain.handle('virtual-directory/list-files', async (event, virtualDirectoryId: number) => {
    return await virtualDirectoryService.listFiles(virtualDirectoryId)
  })
  ipcMain.handle(
    'virtual-directory/get-tree-snapshot-as-tree',
    async (event, virtualDirectoryId: number) => {
      return await virtualDirectoryService.getTreeSnapshotAsTree(virtualDirectoryId)
    }
  )
  ipcMain.handle(
    'virtual-directory/export-to-physical',
    async (event, virtualDirectoryId: number) => {
      // 费用由 PaymentFlowDialog 在前端扣除，此处不再重复扣费
      return await virtualDirectoryService.exportToPhysical(virtualDirectoryId)
    }
  )
  ipcMain.handle(
    'virtual-directory/export-by-preview-tree',
    async (
      event,
      params: {
        type: 'virtual' | 'real'
        tree: any[]
        options: {
          flattenToRoot: boolean
          flattenDirectories: boolean
          skipEmptyDirectories: boolean
          enableNestedClassification: boolean
          deduplicateFiles: boolean
        }
        virtualDirectoryId: number
        workspaceDirectoryPath?: string
        virtualDirectoryName?: string
      }
    ) => {
      if (params.type === 'virtual') {
        if (params.tree?.length > 0) {
          const vd = await virtualDirectoryService.get(params.virtualDirectoryId)
          if (!vd) return { success: false, message: t('虚拟目录不存在') }
          const workspace = await databaseService.getWorkspaceDirectoryById(vd.workspaceId)
          if (!workspace) return { success: false, message: t('工作目录不存在') }
          const targetDir = path.join(workspace.path, VIRTUAL_DIRECTORY_ROOT, vd.name)
          await fs.ensureDir(targetDir)
          const result = await exportTreeToDirectory(params.tree, targetDir)
          return result
        }
        return await virtualDirectoryService.exportToPhysical(params.virtualDirectoryId)
      } else {
        if (params.tree?.length > 0 && params.workspaceDirectoryPath) {
          // 真实目录导出：直接在工作目录下按标签名建立子目录并移动文件，不创建外层虚拟目录名文件夹
          const result = await moveTreeToDirectory(params.tree, params.workspaceDirectoryPath)
          // 取 previewTree 第一个节点名，构建完整路径供前端选中
          const firstNodeName = params.tree[0]?.name
          const firstDirPath = firstNodeName
            ? path.join(params.workspaceDirectoryPath, firstNodeName)
            : params.workspaceDirectoryPath
          return {
            success: true,
            statistics: {
              exportedCount: result.exportedCount,
              failedCount: result.failedCount,
              failedFiles: result.failedFiles,
              exportPath: result.exportPath,
              firstDirPath
            }
          }
        }
        if (!organizeRealDirectoryService || !params.workspaceDirectoryPath) {
          return { success: false, message: t('真实目录服务未初始化') }
        }
        const exportResult = await organizeRealDirectoryService.exportVirtualDirectoryById(
          params.virtualDirectoryId,
          params.workspaceDirectoryPath
        )
        return { success: true, statistics: exportResult }
      }
    }
  )
  // 拷贝模式重试导出失败的文件
  ipcMain.handle(
    'virtual-directory/retry-failed-export',
    async (
      event,
      params: {
        failedOperations: Array<{ source: string; target: string }>
      }
    ) => {
      const { failedOperations } = params
      let retrySuccessCount = 0
      const stillFailed: string[] = []

      for (const op of failedOperations) {
        try {
          await fs.ensureDir(path.dirname(op.target))
          await fs.copy(op.source, op.target)
          retrySuccessCount++
        } catch (err) {
          logger.warn(LogCategory.VIRTUAL_DIRECTORY, `[重试] 拷贝失败: ${op.source}`, err)
          stillFailed.push(op.source)
        }
      }

      return {
        success: stillFailed.length === 0,
        retrySuccessCount,
        stillFailedCount: stillFailed.length,
        stillFailed
      }
    }
  )
  ipcMain.handle(
    'virtual-directory/generate-name-and-strategy-candidates',
    async (
      event,
      workspaceId: number,
      count?: number,
      userHint?: string,
      organizeMode?: string,
      selectedFileIds?: number[]
    ) => {
      if (globalLlamaIndexService?.isSwitchingService()) {
        logger.debug(
          LogCategory.MAIN,
          '[IPC] virtual-directory/generate-name-and-strategy-candidates: 模型正在切换中，拒绝请求'
        )
        return {
          success: false,
          status: 'SERVICE_SWITCHING',
          message: t('模型正在切换中，请等待')
        }
      }
      return await analysisQueueService.withComputeYieldLease(
        'generate-name-and-strategy-candidates',
        () =>
          virtualDirectoryService.generateNameAndStrategyCandidates(
            workspaceId,
            count,
            userHint,
            organizeMode as any,
            selectedFileIds
          )
      )
    }
  )
  ipcMain.handle('virtual-directory/check-is-limit-predict', async () => {
    return await virtualDirectoryService.checkIsLimitPredict()
  })
  ipcMain.handle(
    'virtual-directory/generate-external-directory-plan-prompt',
    async (
      _event,
      params: {
        fileCount: number | string
        totalDirCount?: number | string
        fileTypeDistribution: string
        tagsSection?: string
        fileStructurePreview: string
        organizeMode?: string
        anonymize?: boolean
      }
    ) => {
      const currentLanguage =
        ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
      const paragraphId =
        params.organizeMode === 'fast-organize'
          ? 'external-directory-plan-fast-prompt'
          : 'external-directory-plan-prompt'
      const isAnonymized = Boolean(params.anonymize)
      const EMPTY_SENTINEL = '__FIREFLY_EMPTY_PREVIEW__'
      const templateVars = {
        fileCount: String(params.fileCount || 0),
        totalDirCount: String(params.totalDirCount || 6),
        fileTypeDistribution: params.fileTypeDistribution || '',
        tagsSection: params.tagsSection || '',
        fileStructurePreview: isAnonymized ? EMPTY_SENTINEL : params.fileStructurePreview || ''
      }
      let prompt = await loadPromptParagraph(paragraphId, currentLanguage, templateVars)
      // 兜底降级：若特定模式段落未能加载，回退到通用外部规划提示词
      if (!prompt && paragraphId !== 'external-directory-plan-prompt') {
        prompt = await loadPromptParagraph(
          'external-directory-plan-prompt',
          currentLanguage,
          templateVars
        )
      }
      // 脱敏模式：移除抽样文件名预览段落（兼容多语种标题及单行/多行编译结果）
      if (prompt && isAnonymized) {
        prompt = prompt
          .replace(
            /\s*##\s*[^\n#<>]*?\s*<file_structure_preview>[\s\S]*?<\/file_structure_preview>/g,
            ''
          )
          .replace(/<file_structure_preview>[\s\S]*?<\/file_structure_preview>/g, '')
          .replace(new RegExp(EMPTY_SENTINEL, 'g'), '')
      }
      return prompt
    }
  )
  ipcMain.handle(
    'virtual-directory/generate-hac-cluster-scheme',
    async (_event, workspaceId: number, selectedFileIds?: number[], userPrompt?: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      // 功能开关降级：向量数据源迁移期间禁用
      if (!HAC_FEATURE_FLAGS.ENABLE_HAC_CLUSTERING) return null
      return await virtualDirectoryService.generateHACClusterScheme(
        workspaceId,
        selectedFileIds,
        userPrompt
      )
    }
  )
  ipcMain.handle(
    'virtual-directory/save-from-plan',
    async (
      _event,
      workspaceId: number,
      name: string,
      structure: {
        summary: string
        directories: any[]
        autoRouteEnabled?: boolean
        intentConfig?: Record<string, unknown> | null
      }
    ) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.saveFromPlan(workspaceId, name, {
        summary: structure.summary || '',
        directories: structure.directories || [],
        autoRouteEnabled: Boolean(structure.autoRouteEnabled),
        intentConfig: structure.intentConfig ?? null
      } as any)
    }
  )
  ipcMain.handle(
    'virtual-directory/get-incremental-files-to-organize',
    async (
      _event,
      workspaceDirectoryPath: string,
      virtualDirectoryId: number,
      workspaceId?: number
    ) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      let wsId = workspaceId
      if (!wsId && workspaceDirectoryPath) {
        const ws = await databaseService.findRootWorkspaceDirectory(workspaceDirectoryPath)
        if (ws) wsId = ws.id
      }

      // 获取当前工作区的全量已分析文件
      const files = await virtualDirectoryService.getFilteredFiles({
        selectedTags: [],
        sortBy: 'name',
        sortOrder: 'asc',
        workspaceDirectoryPath
      })

      return await virtualDirectoryService.getIncrementalFilesToOrganize(
        wsId || 0,
        virtualDirectoryId,
        files || []
      )
    }
  )

  ipcMain.handle(
    'virtual-directory/sync-incremental-directory-tree',
    async (_event, virtualDirectoryId: number, selectedTagsTree: any[]) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.syncIncrementalDirectoryTree(
        virtualDirectoryId,
        selectedTagsTree
      )
    }
  )
  ipcMain.handle(
    'virtual-directory/sync-physical-hardlinks',
    async (_event, virtualDirectoryId: number, workspacePath: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.syncPhysicalHardlinks(virtualDirectoryId, workspacePath)
    }
  )

  registerVirtualDirectoryReorganizeIpc()
  registerVirtualDirectoryOrganizeIpc()
  registerVirtualDirectoryContextAndBatchIpc()
}
