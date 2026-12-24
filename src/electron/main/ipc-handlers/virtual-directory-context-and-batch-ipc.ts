import { ipcMain } from 'electron'
import path from 'node:path'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { logger, LogCategory } from '@firefly/shared'
import { databaseService } from '../../runtime-services/database/database-service'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import { t } from '@app/languages'
import {
  globalLlamaIndexService,
  directoryContextService,
  setDirectoryContextService
} from '../state'
import type { LanguageCode } from '@firefly/types'
import { UnitRecognitionService } from '@firefly/core-engine'
import { resolveUnitRecognitionConfigForPath } from '../../runtime-services/system/workspace-analysis-context'
import { createCoreEngineAdapters } from '../../adapters'
import { NamingDSLEngine } from '../../runtime-services/filesystem/naming-dsl-engine'

/**
 * 注册物理目录只读画像与标签展示名查询 IPC（萤核千寻 search_free 与完整版共用）。
 */
export function registerDirectoryProfileReadIpc() {
  // 渲染进程按当前语言从 tag_aliases SSOT 批量反查受控 tag_code 展示名（供命名模板槽位本地化显示复用）
  ipcMain.handle(
    'resolve-tag-display-names',
    async (_event, codes: string[], locale?: string): Promise<Record<string, string>> => {
      if (!Array.isArray(codes) || codes.length === 0) return {}
      const sanitized = Array.from(
        new Set(
          codes
            .filter((c): c is string => typeof c === 'string')
            .map(c => c.trim())
            .filter(c => c.length > 0 && c.length <= 128)
        )
      ).slice(0, 500)
      if (sanitized.length === 0) return {}
      try {
        return databaseService.resolveTagDisplayNames(sanitized, locale)
      } catch (err) {
        logger.warn(LogCategory.MAIN, '[IPC] resolve-tag-display-names 失败:', err)
        return {}
      }
    }
  )

  // ADR-0086：纯只读目录画像聚合视图（零写副作用、零自动 LLM）
  ipcMain.handle(
    'get-directory-profile-view',
    async (_event, dirPath: string, requestId: string) => {
      const { directoryProfileAggregator } =
        await import('../../runtime-services/filesystem/directory-profile-aggregator')
      return await directoryProfileAggregator.getDirectoryProfileView(dirPath, requestId)
    }
  )

  // ADR-0086：物理目录视图跨子树受控标签三元组筛选（最多展示 500 项）
  ipcMain.handle(
    'filter-directory-files-by-tag',
    async (_event, query: import('@firefly/types').DirectoryTagFilterQuery) => {
      const { directoryProfileAggregator } =
        await import('../../runtime-services/filesystem/directory-profile-aggregator')
      return directoryProfileAggregator.filterDirectoryFilesByTag(query)
    }
  )
}

/**
 * 注册目录上下文、目录画像规则包、批量重命名、批量打标签及批量查重相关 IPC 处理器。
 */
export function registerVirtualDirectoryContextAndBatchIpc() {
  ipcMain.handle('analyze-directory-context', async (event, dirPath: string, force?: boolean) => {
    if (globalLlamaIndexService?.isSwitchingService()) {
      logger.debug(LogCategory.MAIN, '[IPC] analyze-directory-context: 模型正在切换中，拒绝请求')
      return {
        success: false,
        status: 'SERVICE_SWITCHING',
        message: t('模型正在切换中，请等待')
      }
    }
    if (process.env.IS_INTEGRATION_TEST === 'true') {
      return { success: true, directoryType: 'SPEEDY', confidence: 0.5, status: 'MOCK' }
    }
    if (globalLlamaIndexService) {
      try {
        await globalLlamaIndexService.waitForReady(60000)
      } catch (err) {
        return {
          success: false,
          status: 'SERVICE_LOADING',
          message: t('AI 服务正在初始化中，请稍候再试')
        }
      }
    }

    let activeContextService = directoryContextService
    if (!activeContextService && globalLlamaIndexService) {
      const { DirectoryContextService } =
        await import('../../runtime-services/filesystem/directory-context-service')
      activeContextService = new DirectoryContextService(globalLlamaIndexService)
      setDirectoryContextService(activeContextService)
      logger.debug(
        LogCategory.MAIN,
        '[IPC] analyze-directory-context 运行时自愈绑定 directoryContextService 成功'
      )
    }

    if (!activeContextService) throw new Error(t('目录上下文服务未初始化'))
    if (force) {
      analysisQueueService.clearDirectoryContextCache(dirPath)
      // 当用户手动重新分析目录时，如果之前被识别为最小单元，清除单元记录
      try {
        const prevUnit = databaseService.db
          ?.prepare('SELECT id FROM file_units WHERE path = ?')
          .get(dirPath) as any
        if (prevUnit) {
          databaseService.db?.prepare('DELETE FROM file_units WHERE id = ?').run(prevUnit.id)
          logger.debug(LogCategory.MAIN, `[IPC] 目录重新分析时清除旧的最小单元记录: ${dirPath}`)
        }
      } catch (e) {
        logger.warn(LogCategory.MAIN, '[IPC] 清除最小单元记录失败:', dirPath, e)
      }
    }
    // 画象时也检测最小单元并创建记录，与 processDirectory 行为一致
    // 开关关闭时跳过可选识别器（音频专辑/系列文件），与批量分析路径保持一致
    try {
      const adapters = await createCoreEngineAdapters()
      const recognizer = new UnitRecognitionService(adapters.fileSystem, adapters.logger)
      const { enableUnitRecognition } = await resolveUnitRecognitionConfigForPath(dirPath)
      const unitResult = await recognizer.recognizeDirectory(dirPath, !enableUnitRecognition)
      if (unitResult.isUnit) {
        const existingUnit = databaseService.db
          ?.prepare('SELECT id FROM file_units WHERE path = ?')
          .get(dirPath) as any
        if (!existingUnit) {
          const parentPath = path.dirname(dirPath)
          const wsId = (await databaseService.findRootWorkspaceDirectory(dirPath))?.id
          if (wsId) {
            const baseQuality = unitResult.confidence
              ? Math.round(Math.min(unitResult.confidence * 10, 10))
              : undefined
            await databaseService.createUnit({
              name: path.basename(dirPath),
              type: unitResult.unitType || 'unit',
              path: dirPath,
              description: unitResult.reason,
              qualityScore: baseQuality,
              tags: unitResult.unitType ? [unitResult.unitType] : [],
              groupingReason: unitResult.reason,
              groupingConfidence: unitResult.confidence,
              workspaceId: wsId
            })
            logger.debug(
              LogCategory.MAIN,
              `[IPC] 画象时识别为最小单元: ${dirPath} (${unitResult.unitType})`
            )
          }
        }
      }
    } catch (e) {
      logger.warn(LogCategory.MAIN, '[IPC] 画象时最小单元检测失败:', dirPath, e)
    }
    const currentLanguage =
      ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
    return await activeContextService.analyzeDirectoryContext(
      dirPath,
      currentLanguage as LanguageCode,
      force
    )
  })

  ipcMain.handle('clear-directory-context', async (event, dirPath: string) => {
    if (process.env.IS_INTEGRATION_TEST === 'true') {
      return { success: true }
    }

    let activeContextService = directoryContextService
    if (!activeContextService && globalLlamaIndexService) {
      const { DirectoryContextService } =
        await import('../../runtime-services/filesystem/directory-context-service')
      activeContextService = new DirectoryContextService(globalLlamaIndexService)
      setDirectoryContextService(activeContextService)
      logger.debug(
        LogCategory.MAIN,
        '[IPC] clear-directory-context 运行时自愈绑定 directoryContextService 成功'
      )
    }

    if (!activeContextService) throw new Error(t('目录上下文服务未初始化'))
    analysisQueueService.clearDirectoryContextCache(dirPath)
    return await activeContextService.clearDirectoryContext(dirPath)
  })

  ipcMain.handle(
    'update-directory-context-analysis',
    async (
      event,
      dirPath: string,
      updates: {
        namingPattern?: string
        analysisStrategy?: string
        namingTemplate?: string
        inheritMode?: {
          analysisStrategy?: 'inherit' | 'current_only' | 'broadcast'
          namingPattern?: 'inherit' | 'current_only' | 'broadcast'
          namingTemplate?: 'inherit' | 'current_only' | 'broadcast'
        }
      }
    ) => {
      let activeContextService = directoryContextService
      if (!activeContextService && globalLlamaIndexService) {
        const { DirectoryContextService } =
          await import('../../runtime-services/filesystem/directory-context-service')
        activeContextService = new DirectoryContextService(globalLlamaIndexService)
        setDirectoryContextService(activeContextService)
      }

      if (!activeContextService) throw new Error(t('目录上下文服务未初始化'))
      await activeContextService.updateDirectoryContextAnalysis(dirPath, updates)
      // 同步清理分析队列中该目录及其子目录的上下文缓存，避免热改配置后文件分析继续读脏缓存
      analysisQueueService.clearDirectoryContextCache(dirPath)
      return { success: true }
    }
  )

  ipcMain.handle('get-effective-directory-config', async (event, dirPath: string) => {
    let activeContextService = directoryContextService
    if (!activeContextService && globalLlamaIndexService) {
      const { DirectoryContextService } =
        await import('../../runtime-services/filesystem/directory-context-service')
      activeContextService = new DirectoryContextService(globalLlamaIndexService)
      setDirectoryContextService(activeContextService)
    }

    if (!activeContextService) return null
    return await activeContextService.getEffectiveDirectoryConfig(dirPath)
  })

  // 注册物理目录只读画像与标签查询 IPC
  registerDirectoryProfileReadIpc()

  ipcMain.handle('apply-directory-naming-template-to-files', async (event, dirPath: string) => {
    let activeContextService = directoryContextService
    if (!activeContextService && globalLlamaIndexService) {
      const { DirectoryContextService } =
        await import('../../runtime-services/filesystem/directory-context-service')
      activeContextService = new DirectoryContextService(globalLlamaIndexService)
      setDirectoryContextService(activeContextService)
    }

    if (!activeContextService) throw new Error(t('目录上下文服务未初始化'))
    return await activeContextService.applyNamingTemplateToDirectoryFiles(dirPath)
  })

  // ADR-0086：查询可安全应用命名模板的目标文件数 N（与 applyNamingTemplateToDirectoryFiles 共享同一 SSOT 谓词）
  ipcMain.handle('count-directory-naming-template-targets', async (_event, dirPath: string) => {
    let activeContextService = directoryContextService
    if (!activeContextService && globalLlamaIndexService) {
      const { DirectoryContextService } =
        await import('../../runtime-services/filesystem/directory-context-service')
      activeContextService = new DirectoryContextService(globalLlamaIndexService)
      setDirectoryContextService(activeContextService)
    }
    if (!activeContextService) return 0
    return await activeContextService.countEligibleNamingTemplateFiles(dirPath)
  })

  // ADR-0086：通道 B 生成三合一目录规则包（受 LocalInferenceLease 二方仲裁）
  ipcMain.handle(
    'generate-directory-policy-pack',
    async (_event, dirPath: string, signalId: string, language?: string) => {
      const { generateDirectoryPolicyPack } =
        await import('../../runtime-services/filesystem/directory-policy-generator')
      return await generateDirectoryPolicyPack(
        dirPath,
        signalId,
        language ? { language } : undefined
      )
    }
  )

  // ADR-0086：取消通道 B 生成任务（含 60s TTL pendingCancelSignals 防乱序泄漏）
  ipcMain.handle('cancel-directory-policy-generation', async (_event, signalId: string) => {
    const { cancelDirectoryPolicyGeneration } =
      await import('../../runtime-services/filesystem/directory-policy-generator')
    return cancelDirectoryPolicyGeneration(signalId)
  })

  // ─── 批量重命名 IPC 处理程序 ─────────────────────────────────────────────
  ipcMain.handle('batch-rename:preview', async (event, template: string, files: any[]) => {
    return NamingDSLEngine.generatePreview(template, files, databaseService.db)
  })

  ipcMain.handle('batch-rename:execute', async (event, template: string, files: any[]) => {
    return await NamingDSLEngine.executeBatchRename(template, files, databaseService.db)
  })

  ipcMain.handle('batch-rename:random-template', async () => {
    return NamingDSLEngine.getRandomTemplate()
  })

  // ─── 批量打标签 & 标签全局删除 IPC ───────────────────────────────────────
  ipcMain.handle('batch-tag:apply', async (event, operation: any) => {
    const res = await databaseService.batchApplyTags(operation)
    const { notifySmartClusterWorkspaceMutated } =
      await import('@pro/smart-clustering/smart-clustering-orchestrator')
    notifySmartClusterWorkspaceMutated()
    return res
  })

  ipcMain.handle(
    'batch-tag:inspect-controlled-tags',
    async (event, items: any[], language?: string) => {
      const { omniService } = await import('../../runtime-services/system/omni-service')
      return await omniService.inspectControlledTags(items, language)
    }
  )

  ipcMain.handle(
    'delete-tag-globally',
    async (
      event,
      dimensionId: number | string,
      tagName: string,
      options?: {
        code?: string
        codePath?: string
        codePaths?: string[]
        viaParentCode?: string
      }
    ) => {
      const res = await databaseService.deleteTagGlobally(dimensionId, tagName, options)
      const { notifySmartClusterWorkspaceMutated } =
        await import('@pro/smart-clustering/smart-clustering-orchestrator')
      notifySmartClusterWorkspaceMutated()
      return res
    }
  )

  // ─── 批量查重与安全清理 IPC ───────────────────────────────────────────────
  ipcMain.handle('duplicate:scan', async (event, options: any) => {
    const { duplicateDetectionService } =
      await import('../../runtime-services/filesystem/duplicate-detection-service')
    return await duplicateDetectionService.scanDuplicates(options, progressData => {
      try {
        if (!event.sender.isDestroyed()) {
          event.sender.send('duplicate:scan-progress', progressData)
        }
      } catch {
        /* webContents 可能已销毁，安全忽略 */
      }
    })
  })

  ipcMain.handle('duplicate:trash', async (event, filePaths: string[]) => {
    const { duplicateDetectionService } =
      await import('../../runtime-services/filesystem/duplicate-detection-service')
    return await duplicateDetectionService.trashDuplicateFiles(filePaths)
  })

  ipcMain.handle(
    'duplicate:execute-fix',
    async (event, action: any, filePaths: string[], workspaceDirectoryPath?: string) => {
      const { duplicateDetectionService } =
        await import('../../runtime-services/filesystem/duplicate-detection-service')
      return await duplicateDetectionService.executeStrategyFix(
        action,
        filePaths,
        workspaceDirectoryPath
      )
    }
  )

  ipcMain.handle('duplicate:apply-keep-rule', async (event, groups: any[], rule: any) => {
    const { duplicateDetectionService } =
      await import('../../runtime-services/filesystem/duplicate-detection-service')
    duplicateDetectionService.applySmartRecommendKeep(groups, rule)
    return groups
  })
}
