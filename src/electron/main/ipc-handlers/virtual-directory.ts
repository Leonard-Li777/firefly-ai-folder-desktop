import { ipcMain } from 'electron'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import {
  logger,
  LogCategory,
  sanitizeDirectoryName,
  isTestEnvironment,
  HAC_FEATURE_FLAGS
} from '@firefly/shared'
import { userTierService } from '../../runtime-services/user-tier/user-tier-service'
import { databaseService } from '../../runtime-services/database/database-service'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import { t } from '@app/languages'
import {
  virtualDirectoryService,
  organizeRealDirectoryService,
  reorganizePauseFlags,
  reorganizeEndFlags,
  globalLlamaIndexService,
  directoryContextService,
  setDirectoryContextService,
  coreEngine
} from '../state'
import { checkLicenseAndNotify } from '../utils'
import { LicenseStatus } from '../../runtime-services/system/license-service'
import type { LanguageCode, PhysicalExportResult, SelectedTag } from '@firefly/types'
import {
  UnitRecognitionService,
  loadPromptParagraph,
  IdentityMatchService,
  PathCosineService,
  buildDirectoryPrompt,
  buildFilePrompt,
  generateSemanticVector,
  type MatchPerspectivesRequest,
  type CalculateFilePathsCosineRequest,
  type FileMetaItem
} from '@firefly/core-engine'
import { OmniService } from '../../runtime-services/system/omni-service'
import { omniClient } from '../../services/omni-client'
import {
  FileSemanticRepresentationService,
  fileSemanticRepresentationService
} from '../../runtime-services/filesystem/file-semantic-representation-service'
import { canonicalTextService } from '../../runtime-services/analysis-queue-service/canonical-text-service'
import { createCoreEngineAdapters } from '../../adapters'
import fs from 'fs-extra'
import path from 'node:path'
import { VIRTUAL_DIRECTORY_ROOT } from '../../runtime-services/filesystem/virtual-directory-service/utils'
import { NamingDSLEngine } from '../../runtime-services/filesystem/naming-dsl-engine'
import { isGemmaMrlDim, resolveGemmaDim } from '../../utils/embedding-dim'

/** 批量整理会话级文本特征向量缓存 (fileId -> number[])，防投毒且杜绝重复推理 */
const organizeSessionVectorCache = new Map<number, number[]>()

/**
 * 待整理批次的聚合语义向量（`files.canonical_text` -> 确定性语义投影 -> 逐文件平均 -> L2 归一化）。
 *
 * 为什么用 `canonical_text`：这是分析阶段已经把「智能名 + 元数据轴 + 内容标签 + 描述」拼好的
 * 匹配串（见 canonical-text-service），是系统里唯一为「匹配向量计算」预拼的字段；再从
 * `file_tag_relations` 重新拼标签既重复又更稀疏。
 *
 * 投影必须与烘焙脚本 `bake-preset-organize-assets.py::generate_semantic_vector` 逐元素一致
 * （由 parity 测试门禁），否则与 `structures_*.bin` 不在同一空间，余弦无意义。
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

async function buildAggregateCanonicalVector(
  fileIds: number[],
  dim: number
): Promise<number[] | undefined> {
  const db = databaseService.db
  if (!db || !fileIds || fileIds.length === 0) return undefined

  try {
    const chunkSize = 500
    const agg = new Array<number>(dim).fill(0)
    let used = 0

    for (let i = 0; i < fileIds.length; i += chunkSize) {
      const chunk = fileIds.slice(i, i + chunkSize)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `
          SELECT f.canonical_text AS canonical_text
          FROM workspace_files wf
          INNER JOIN files f ON f.file_fingerprint = wf.file_fingerprint
          WHERE wf.id IN (${placeholders})
        `
        )
        .all(...chunk) as Array<{ canonical_text: string | null }>

      for (const row of rows) {
        const text = row.canonical_text
        if (!text || !text.trim()) continue
        // 领域基底与模板侧保持一致（模板向量以 domain_template 烘焙），否则向量不在同一空间
        const v = generateSemanticVector({
          text,
          domainId: 'domain_template',
          taskTags: [],
          dim
        })
        for (let d = 0; d < dim; d++) agg[d] += v[d]
        used++
      }
      if (i + chunkSize < fileIds.length) {
        await yieldToEventLoop()
      }
    }

    if (used === 0) return undefined

    let normSq = 0
    for (let d = 0; d < dim; d++) normSq += agg[d] * agg[d]
    const norm = Math.sqrt(normSq)
    if (norm < 1e-12) return undefined
    for (let d = 0; d < dim; d++) agg[d] /= norm
    return agg
  } catch (err) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      '[IPC] 聚合 canonical_text 语义向量失败，降级为不使用该通道:',
      err
    )
    return undefined
  }
}

/**
 * 待整理批次的扩展名计数（`文件原名末段扩展名` -> 文件数）。
 *
 * 供「媒体类型占比」通道使用：运行期只负责统计扩展名分布，扩展名到受控媒体类型码的映射
 * 完全由烧录期物化（`structures.meta.json::media_type_code_by_extension`），此处禁止硬编码。
 */
async function buildExtensionCounts(
  fileIds: number[]
): Promise<Record<string, number> | undefined> {
  const db = databaseService.db
  if (!db || !fileIds || fileIds.length === 0) return undefined

  try {
    const chunkSize = 500
    const counts: Record<string, number> = {}
    let total = 0

    for (let i = 0; i < fileIds.length; i += chunkSize) {
      const chunk = fileIds.slice(i, i + chunkSize)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `
          SELECT f.extension AS ext
          FROM workspace_files wf
          INNER JOIN files f ON f.file_fingerprint = wf.file_fingerprint
          WHERE wf.id IN (${placeholders})
        `
        )
        .all(...chunk) as Array<{ ext: string | null }>

      for (const row of rows) {
        // `files.extension` 已是归一化后的带点扩展名（如 `.avi`），直接去点小写即可
        const ext = (row.ext || '').trim().replace(/^\./, '').toLowerCase()
        if (!ext) continue
        counts[ext] = (counts[ext] || 0) + 1
        total++
      }
      if (i + chunkSize < fileIds.length) {
        await yieldToEventLoop()
      }
    }

    return total > 0 ? counts : undefined
  } catch (err) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      '[IPC] 统计批次扩展名分布失败，降级为不使用媒体类型通道:',
      err
    )
    return undefined
  }
}

async function exportTreeToDirectory(
  tree: any[],
  targetDir: string
): Promise<PhysicalExportResult> {
  let exportedCount = 0
  let failedCount = 0
  const failedFiles: string[] = []

  const walk = async (nodes: any[], currentPath: string) => {
    for (const node of nodes) {
      const dirPath = path.join(currentPath, node.name)
      try {
        await fs.ensureDir(dirPath)
      } catch {
        failedCount++
        continue
      }
      for (const f of node.files || []) {
        const sourcePath = f.originalPath || f.path
        if (!sourcePath || !(await fs.pathExists(sourcePath))) {
          failedCount++
          failedFiles.push(sourcePath || 'Unknown')
          continue
        }
        const swap =
          ConfigOrchestrator.getInstance().getValue<boolean>('SWAP_FILE_NAME_DISPLAY') ?? false
        // 最高优先级：优先直接获取物理磁盘文件绝对路径的真实文件名
        const realDiskName = sourcePath ? path.basename(sourcePath) : ''
        const rawName = realDiskName || f._rawName || f.name || ''
        const rawSmartName = f._rawSmartName || f.smartName || rawName
        const targetFileName = swap ? rawName || rawSmartName : rawSmartName || rawName
        const targetPath = path.join(dirPath, targetFileName)

        logger.debug(LogCategory.FILE_ORGANIZATION, '[exportTreeToDirectory] 导出文件', {
          sourcePath,
          swap,
          realDiskName,
          rawName,
          rawSmartName,
          targetFileName,
          targetPath
        })
        try {
          if (await fs.pathExists(targetPath)) {
            exportedCount++
            continue
          }
          await fs.link(sourcePath, targetPath).catch(() => fs.symlink(sourcePath, targetPath))
          exportedCount++
        } catch {
          failedCount++
          failedFiles.push(sourcePath)
        }
      }
      if (node.subdirectories?.length > 0) {
        await walk(node.subdirectories, dirPath)
      }
    }
  }

  await walk(tree, targetDir)
  return {
    success: failedCount === 0,
    exportedCount,
    failedCount,
    failedFiles,
    exportPath: targetDir
  }
}

/**
 * 移动文件到真实目录（适用于「导出真实目录」功能）
 * 与 exportTreeToDirectory 不同，此函数使用 fs.rename 移动文件而非创建链接
 */
async function moveTreeToDirectory(tree: any[], targetDir: string): Promise<PhysicalExportResult> {
  let exportedCount = 0
  let failedCount = 0
  const failedFiles: string[] = []
  const movedSourcePaths = new Set<string>()

  const walk = async (nodes: any[], currentPath: string) => {
    for (const node of nodes) {
      const dirPath = path.join(currentPath, node.name)
      try {
        await fs.ensureDir(dirPath)
      } catch {
        failedCount++
        continue
      }
      for (const f of node.files || []) {
        const sourcePath = f.originalPath || f.path
        if (!sourcePath) {
          failedCount++
          failedFiles.push('Unknown')
          continue
        }

        // 物理整理落盘多归属保护：同一物理文件仅对 Top-1 路径执行物理移动，跳过后续多归属路径移动
        if (movedSourcePaths.has(sourcePath)) {
          logger.debug(
            LogCategory.FILE_ORGANIZATION,
            '[moveTreeToDirectory] 多归属文件已在首选路径移动，跳过重复物理移动',
            {
              sourcePath,
              targetDir: dirPath
            }
          )
          continue
        }

        if (!(await fs.pathExists(sourcePath))) {
          failedCount++
          failedFiles.push(sourcePath)
          continue
        }
        const swap =
          ConfigOrchestrator.getInstance().getValue<boolean>('SWAP_FILE_NAME_DISPLAY') ?? false
        // 最高优先级：优先直接获取物理磁盘文件绝对路径的真实文件名
        const realDiskName = sourcePath ? path.basename(sourcePath) : ''
        const rawName = realDiskName || f._rawName || f.name || ''
        const rawSmartName = f._rawSmartName || f.smartName || rawName
        const targetFileName = swap ? rawName || rawSmartName : rawSmartName || rawName
        const targetPath = path.join(dirPath, targetFileName)

        logger.debug(LogCategory.FILE_ORGANIZATION, '[moveTreeToDirectory] 移动文件导出真实目录', {
          sourcePath,
          swap,
          realDiskName,
          rawName,
          rawSmartName,
          targetFileName,
          targetPath
        })
        try {
          if (await fs.pathExists(targetPath)) {
            exportedCount++
            continue
          }
          await fs.move(sourcePath, targetPath, { overwrite: false })
          exportedCount++
        } catch (e: any) {
          failedCount++
          failedFiles.push(sourcePath)
          logger.error(LogCategory.FILE_ORGANIZATION, '[导出真实目录] 移动文件失败', {
            sourcePath,
            targetPath,
            error: e.message
          })
        }
      }
      if (node.subdirectories?.length > 0) {
        await walk(node.subdirectories, dirPath)
      }
    }
  }

  await walk(tree, targetDir)
  return {
    success: failedCount === 0,
    exportedCount,
    failedCount,
    failedFiles,
    exportPath: targetDir
  }
}

export function registerVirtualDirectoryIPCHandlers() {
  // 已分析目录相关 (原虚拟目录)
  ipcMain.handle(
    'analyzed-directory/get-dimension-groups',
    async (
      event,
      options?:
        | {
            workspaceDirectoryPath?: string
            workspaceId?: number
            language?: string
            excludeExtensionDimension?: boolean
            removeEmptyTags?: boolean
            virtualDirectoryId?: number
            selectedTags?: SelectedTag[]
            unionMode?: 'union' | 'intersection'
            includeAllPresetTags?: boolean
            forceRefresh?: boolean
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
        forceRefresh: opts.forceRefresh
      })
    }
  )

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
      return await virtualDirectoryService.generateNameAndStrategyCandidates(
        workspaceId,
        count,
        userHint,
        organizeMode as any,
        selectedFileIds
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
      }
    ) => {
      const currentLanguage =
        ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
      const paragraphId =
        params.organizeMode === 'fast-organize'
          ? 'external-directory-plan-fast-prompt'
          : 'external-directory-plan-prompt'
      let prompt = await loadPromptParagraph(paragraphId, currentLanguage, {
        fileCount: String(params.fileCount || 0),
        totalDirCount: String(params.totalDirCount || 6),
        fileTypeDistribution: params.fileTypeDistribution || '',
        tagsSection: params.tagsSection || '',
        fileStructurePreview: params.fileStructurePreview || ''
      })
      // 兜底降级：若特定模式段落未能加载，回退到通用外部规划提示词
      if (!prompt && paragraphId !== 'external-directory-plan-prompt') {
        prompt = await loadPromptParagraph('external-directory-plan-prompt', currentLanguage, {
          fileCount: String(params.fileCount || 0),
          totalDirCount: String(params.totalDirCount || 6),
          fileTypeDistribution: params.fileTypeDistribution || '',
          tagsSection: params.tagsSection || '',
          fileStructurePreview: params.fileStructurePreview || ''
        })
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
      structure: { summary: string; directories: any[] }
    ) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.saveFromPlan(workspaceId, name, {
        summary: structure.summary || '',
        directories: structure.directories || []
      })
    }
  )
  ipcMain.handle(
    'virtual-directory/estimate-reorganize-batches',
    async (_event, virtualDirectoryId: number, options: any) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      // 估算整理批次只做数据库查询与数学计算，不调用 AI，模型切换期间仍可正常估算；
      // 仅当核心引擎尚未创建/初始化完成时返回 0，前端会回退到本地估算
      if (!coreEngine || !coreEngine.isInitialized()) {
        logger.warn(
          LogCategory.MAIN,
          '[IPC] virtual-directory/estimate-reorganize-batches: 核心引擎未就绪，返回 0'
        )
        return 0
      }
      return await virtualDirectoryService.estimateReorganizeBatches(virtualDirectoryId, {
        ...options,
        language: ConfigOrchestrator.getInstance().getValue('DEFAULT_LANGUAGE') as string
      })
    }
  )
  ipcMain.handle(
    'virtual-directory/reorganize',
    async (event, virtualDirectoryId: number, options: any) => {
      if (globalLlamaIndexService?.isSwitchingService()) {
        logger.debug(
          LogCategory.MAIN,
          '[IPC] virtual-directory/reorganize: 模型正在切换中，拒绝请求'
        )
        return {
          success: false,
          status: 'SERVICE_SWITCHING',
          message: t('模型正在切换中，请等待')
        }
      }
      // 等待 AI 服务就绪，避免核心引擎尚未创建时抛出“核心引擎未初始化”错误
      if (globalLlamaIndexService) {
        try {
          await globalLlamaIndexService.waitForReady(60000)
        } catch (err) {
          logger.warn(LogCategory.MAIN, '[IPC] virtual-directory/reorganize: AI 服务未就绪:', err)
          return {
            success: false,
            status: 'SERVICE_LOADING',
            message: t('AI 服务正在初始化中，请稍候再试')
          }
        }
      }
      // 核心引擎尚未创建/初始化完成（初始化阶段刚结束存在极短竞争窗口），同样返回未就绪提示
      if (!coreEngine || !coreEngine.isInitialized()) {
        logger.warn(LogCategory.MAIN, '[IPC] virtual-directory/reorganize: 核心引擎未就绪')
        return {
          success: false,
          status: 'SERVICE_LOADING',
          message: t('AI 服务正在初始化中，请稍候再试')
        }
      }
      // 整理容量：记录大文件数日志，遵从用户选择权继续执行整理
      if (!options?.isRescue) {
        let fileCount =
          options?.fileIds?.length ??
          options?.selectedFileIds?.length ??
          options?.files?.length ??
          undefined
        if (fileCount === undefined) {
          if (options?.workspaceDirectoryPath && organizeRealDirectoryService) {
            fileCount = organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(
              options.workspaceDirectoryPath
            )
          } else if (virtualDirectoryId > 0 && virtualDirectoryService) {
            fileCount =
              await virtualDirectoryService.getVirtualDirectoryFileCount(virtualDirectoryId)
          }
        }
        if (fileCount !== undefined && fileCount > 500) {
          logger.warn(
            LogCategory.MAIN,
            '[IPC] virtual-directory/reorganize: 待推导文件数较大，遵从用户选择继续执行整理',
            { fileCount }
          )
        }
      }

      reorganizePauseFlags.set(virtualDirectoryId, false)
      reorganizeEndFlags.set(virtualDirectoryId, false)
      return await virtualDirectoryService.reorganize(virtualDirectoryId, {
        ...options,
        language: ConfigOrchestrator.getInstance().getValue('DEFAULT_LANGUAGE') as string,
        onProgress: progress => {
          event.sender.send('virtual-directory/reorganize-progress', {
            ...progress,
            isRescue: Boolean(options?.isRescue)
          })
        },
        checkPaused: async () => {
          while (reorganizePauseFlags.get(virtualDirectoryId)) {
            if (reorganizeEndFlags.get(virtualDirectoryId)) return false
            await new Promise(resolve => setTimeout(resolve, 200))
          }
          return !reorganizeEndFlags.get(virtualDirectoryId)
        }
      })
    }
  )
  ipcMain.handle(
    'virtual-directory/pause-reorganize',
    async (_event, virtualDirectoryId: number) => {
      reorganizePauseFlags.set(virtualDirectoryId, true)
      return { success: true }
    }
  )
  ipcMain.handle(
    'virtual-directory/resume-reorganize',
    async (_event, virtualDirectoryId: number) => {
      reorganizePauseFlags.set(virtualDirectoryId, false)
      return { success: true }
    }
  )
  ipcMain.handle('virtual-directory/end-reorganize', async (_event, virtualDirectoryId: number) => {
    reorganizePauseFlags.set(virtualDirectoryId, false)
    reorganizeEndFlags.set(virtualDirectoryId, true)
    return { success: true }
  })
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
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.getAnalyzedFilesCount(workspaceDirectoryPath)
    }
  )
  ipcMain.handle('analyzed-directory/get-private-analyzed-files-count', async () => {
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
      const rawProfile =
        ConfigOrchestrator.getInstance().getValue<string>('AI_EMBEDDING_PROFILE') || 'classic_light'
      const mrlDim =
        ConfigOrchestrator.getInstance().getValue<number>('EMBEDDING_MRL_DIMENSION') || 512

      // 整理容量：记录大文件数日志，遵从用户选择权继续执行余弦打分计算（不硬阻断用户）
      let candidateCount = request.fileIds?.length
      if (candidateCount === undefined && request.workspaceId && organizeRealDirectoryService) {
        candidateCount = organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(
          request.workspaceId
        )
      }
      const capacityLimit =
        ConfigOrchestrator.getInstance().getValue<number>('ORGANIZE_CAPACITY_LIMIT') ?? 3000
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

      let activeProfile: string = rawProfile
      let activeDim = 384

      // 维度契约（方案 §3.4）：gemma_unified 只允许 256/512/768，1024 不是合法槽位。
      // 维度一律以配置的 EMBEDDING_MRL_DIMENSION 为准（非法值回退 512 并告警），
      // 禁止再用 aiProfile 字符串嗅探出 1024 这种非法维度。
      const gemmaActive = request.aiProfile
        ? request.aiProfile.includes('gemma')
        : rawProfile === 'gemma_unified'
      if (gemmaActive && !isGemmaMrlDim(mrlDim)) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[IPC] EMBEDDING_MRL_DIMENSION=${mrlDim} 不是合法 MRL 槽位 (256/512/768)，已回退 512`
        )
      }

      if (request.aiProfile) {
        if (request.aiProfile.includes('gemma')) {
          activeProfile = 'gemma_unified'
          activeDim = resolveGemmaDim(request.aiProfile, mrlDim)
        } else {
          activeProfile = 'classic_light'
          activeDim = 384
        }
      } else {
        if (rawProfile === 'gemma_unified') {
          activeProfile = 'gemma_unified'
          activeDim = resolveGemmaDim(rawProfile, mrlDim)
        } else {
          activeProfile = 'classic_light'
          activeDim = 384
        }
      }

      const cosineService = PathCosineService.getInstance()
      const paths = request.paths || request.candidatePaths || []
      const injectedFileVectors: Record<number, number[]> = request.injectedFileVectors
        ? { ...request.injectedFileVectors }
        : {}
      const injectedPathVectors: Record<string, number[]> = request.injectedPathVectors
        ? { ...request.injectedPathVectors }
        : {}
      const injectedFileMeta: Record<number, FileMetaItem> = request.injectedFileMeta
        ? { ...request.injectedFileMeta }
        : {}
      // 1. 从 SQLite 批量拉取全字段文件元数据 (若调用方未提供 injectedFileMeta)
      if (request.fileIds && request.fileIds.length > 0) {
        try {
          const db = databaseService.db
          if (db) {
            const fileIds = request.fileIds || []
            const CHUNK_SIZE = 500
            for (let i = 0; i < fileIds.length; i += CHUNK_SIZE) {
              const chunk = fileIds.slice(i, i + CHUNK_SIZE)
              const placeholders = chunk.map(() => '?').join(',')
              const rows = db
                .prepare(
                  `
                SELECT
                  wf.id AS file_id,
                  wf.name AS raw_name,
                  wf.file_fingerprint AS file_fingerprint,
                  f.extension AS extension,
                  f.file_group AS file_group,
                  f.smart_name AS smart_name,
                  f.description AS description,
                  f.canonical_text AS canonical_text,
                  ftr.tag_code AS tag_code,
                  ftr.tag_group AS tag_group,
                  tp.code_path AS code_path
                FROM workspace_files wf
                LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
                LEFT JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
                LEFT JOIN tag_paths tp ON tp.path_id = ftr.path_id
                WHERE wf.id IN (${placeholders})
                ORDER BY wf.id ASC, COALESCE(ftr.confidence, 0) DESC, ftr.tag_code ASC
              `
                )
                .all(...chunk) as Array<{
                file_id: number
                raw_name: string | null
                file_fingerprint: string | null
                extension: string | null
                file_group: string | null
                smart_name: string | null
                description: string | null
                canonical_text: string | null
                tag_code: string | null
                tag_group: string | null
                code_path: string | null
              }>

              for (const row of rows) {
                if (!injectedFileMeta[row.file_id]) {
                  injectedFileMeta[row.file_id] = {
                    smartName: row.smart_name || undefined,
                    rawName: row.raw_name || `file_${row.file_id}`,
                    tags: [],
                    tagCodes: [],
                    codePaths: [],
                    description: row.description || undefined,
                    fileGroup: row.file_group || undefined,
                    extension: row.extension || undefined
                  }
                }
                const meta = injectedFileMeta[row.file_id]
                if (row.tag_code && !meta.tagCodes?.includes(row.tag_code)) {
                  meta.tagCodes?.push(row.tag_code)
                }
                if (row.code_path) {
                  const codeChain = row.code_path.split('/').filter(Boolean)
                  if (codeChain.length > 0) {
                    meta.codePaths?.push(codeChain)
                    // 模型 B：name_path 物化列已删除，parts 由 code_path 拆段实时译名（禁物化）
                    const leaf = codeChain[codeChain.length - 1]
                    const currentLang =
                      ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
                      'zh-CN'
                    const displayMap = databaseService.resolveTagDisplayNames([leaf], currentLang)
                    const tagName = displayMap[leaf] || leaf.split('.').pop() || leaf
                    if (tagName && !meta.tags?.includes(tagName)) {
                      meta.tags?.push(tagName)
                    }
                  }
                }
              }
              if (i + CHUNK_SIZE < fileIds.length) {
                await yieldToEventLoop()
              }
            }
          }
        } catch (err) {
          logger.warn(LogCategory.FILE_ORGANIZATION, '[IPC] 提取文件全字段元数据异常:', err)
        }
      }

      // 2. 在线特征向量提取（整理会话级缓存 + Omni batch-embed-text，防投毒隔离）
      try {
        const omni = OmniService.getInstance()

        // 2.1 路径向量提取
        const missingPathPrompts: { path: string; prompt: string }[] = []
        for (const p of paths) {
          if (!injectedPathVectors[p]) {
            const prompt = buildDirectoryPrompt(
              p,
              request.identityName,
              request.templateKeywordsMap?.[p]
            )
            missingPathPrompts.push({ path: p, prompt })
          }
        }

        if (missingPathPrompts.length > 0) {
          const resp = await omni.batchEmbedText(
            missingPathPrompts.map(item => item.prompt),
            { profile: activeProfile, dim: activeDim, timeoutMs: 5000 }
          )
          if (resp && resp.vectors) {
            for (let idx = 0; idx < missingPathPrompts.length; idx++) {
              if (resp.vectors[idx]) {
                injectedPathVectors[missingPathPrompts[idx].path] = resp.vectors[idx]
              }
            }
          }
        }

        // 2.2 文件向量提取（委托 FileSemanticRepresentationService，只读 zvec + 内存 JIT，严禁回写）
        const pendingFileIds: number[] = []
        for (const fId of request.fileIds) {
          if (injectedFileVectors[fId]) continue
          const cached = organizeSessionVectorCache.get(fId)
          if (cached && cached.length === activeDim) {
            injectedFileVectors[fId] = cached
            continue
          }
          pendingFileIds.push(fId)
        }

        if (pendingFileIds.length > 0) {
          const db = databaseService.db
          const semanticService = db
            ? new FileSemanticRepresentationService({
                db,
                omniClient,
                omniService: omni,
                canonicalTextService
              })
            : fileSemanticRepresentationService

          const evidences = await semanticService.getSemanticEvidences(pendingFileIds, {
            requireVector: true,
            readOnly: true,
            embeddingProfile: activeProfile,
            embeddingDim: activeDim,
            onProgress: (currentStep, totalSteps, message) => {
              try {
                event.sender.send('virtual-directory/reorganize-progress', {
                  currentStep,
                  totalSteps,
                  message
                })
              } catch {
                /* webContents 可能已销毁，安全忽略 */
              }
            }
          })

          for (const ev of evidences) {
            if (ev.vector && (ev.vector.length === activeDim || isTestEnvironment())) {
              injectedFileVectors[ev.fileId] = ev.vector
              organizeSessionVectorCache.set(ev.fileId, ev.vector)
            }
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[IPC] Omni batchEmbedText 提取特征向量异常或超时，平稳降级至本体规则打分: ${err.message}`
        )
      }

      return cosineService.calculateFilePathsCosine({
        ...request,
        aiProfile: activeProfile as any,
        injectedFileVectors,
        injectedPathVectors,
        injectedFileMeta
      })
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
        ConfigOrchestrator.getInstance().getValue<number>('ORGANIZE_CAPACITY_LIMIT') ?? 3000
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

      const scheme = await virtualDirectoryService.generateHACClusterScheme(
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
          clusteringMode: params.clusteringMode
        }
      )

      if (!scheme) {
        return {
          success: false,
          summary: t('智能聚类执行失败或有效向量文件数不足'),
          directories: [],
          durationMs: Date.now() - startTime
        }
      }

      return {
        success: true,
        summary: scheme.summary,
        directories: scheme.directories || [],
        durationMs: Date.now() - startTime
      }
    }
  )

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
    // 开关关闭时跳过可选识别器（设计工程/音频专辑/系列文件），与批量分析路径保持一致
    try {
      const adapters = await createCoreEngineAdapters()
      const recognizer = new UnitRecognitionService(adapters.fileSystem, adapters.logger)
      const enableUnitRecognition =
        ConfigOrchestrator.getInstance().getValue<boolean>('ENABLE_UNIT_RECOGNITION')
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
    return await databaseService.batchApplyTags(operation)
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
      return await databaseService.deleteTagGlobally(dimensionId, tagName, options)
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
      } catch {}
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
