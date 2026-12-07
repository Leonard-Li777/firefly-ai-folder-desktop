import {
  AIDirectoryStructure,
  DirectoryNode,
  FileInfoBase,
  VirtualDirectory,
  VirtualDirectoryFileInput,
  DirectoryReorganizeOptions,
  DirectoryReorganizeResult
} from '@firefly/types'
import { FileSemanticRepresentationService } from '../file-semantic-representation-service'
import {
  SmartClusteringOrchestrator,
  type SmartClusteringOptions
} from '@pro/smart-clustering/smart-clustering-orchestrator'
import { saveCentroidsForVirtualDirectory } from '@pro/smart-clustering/virtual-directory-centroid-service'
import { omniClient } from '../../../services/omni-client'
import {
  LogCategory,
  logger,
  DIMENSION_CODES,
  CANONICAL_NAMES,
  SENTINEL_NAMES,
  getCanonicalConceptName,
  buildSemanticText,
  SemanticTagInput
} from '@firefly/shared'
import { sanitizeFolderName } from './utils'
import { createRescueVectorClusterAdapter } from './rescue-vector-cluster-adapter'
import { HAC_FEATURE_FLAGS } from '@firefly/shared'

const FILE_QUALITY_NAME = CANONICAL_NAMES.FILE_QUALITY
const DEFAULT_CLUSTER_FALLBACK_NAME = SENTINEL_NAMES.UNCLASSIFIED
import Database from 'better-sqlite3'
import path from 'node:path'
import { t } from '@app/languages'
import { databaseService } from '../../database/database-service'
// PRD-0044：本地模型身份真相 = 萤核AI引擎桥接快照
import { engineBridgeService } from '../../engine-bridge'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { DirectoryContextService } from '../directory-context-service'
import { unifiedModelManager } from '../../llama/unified-model-manager'
import { ClusteringMode } from '../../system/omni-service'
import { decompressJson, decompressText } from '../../../utils/text-compressor'
import type { EnqueueInput } from '../../analysis-queue-service/types'

/**
 * 判定文本是否含可参与语义嵌入的可见字符。
 *
 * NUL、控制字符、Unicode 替换符与纯空白都不构成有效正文：占位内容（如 `\0`）
 * 若被当作正文送入嵌入模型，会产出与任何主题都无关的垃圾向量并污染聚类。
 */
function hasVisibleText(text: string): boolean {
  for (const ch of text) {
    if (ch === '\uFFFD' || /\s/.test(ch) || /[\u0000-\u001F\u007F-\u009F]/.test(ch)) {
      continue
    }
    return true
  }
  return false
}

function extractVisibleSnippet(content: unknown, maxLen = 80): string {
  if (content === null || content === undefined) return ''
  const text =
    typeof content === 'string' ? content : Buffer.isBuffer(content) ? decompressText(content) : ''
  if (!text) return ''
  const cleaned = text
    .replace(/[\u0000-\u001F\u007F-\u009F\uFFFD]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.slice(0, maxLen)
}

/**
 * 组装参与聚类语义嵌入的兜底富文本（canonical 缺失时的 JIT 编码证据口径）。
 *
 * 工单 08（AC8）已把该公式统一收敛到 `@firefly/shared` 的 `buildSemanticText`：
 * 二者都是「名称（剥掉模板骨架）→ 主题标签 → 描述 → 正文」的句号拼接、零模板前缀，
 * 但 `buildSemanticText` 额外做了机器流水号名称识别与 120/120/60/256 码点分段契约，
 * 因此这里直接复用，不再维护第二套近似实现（旧的 `buildClusterEmbeddingText` 已删除）。
 *
 * 仅保留本文件的调用封装，便于单点调整「聚类是否要额外带正文」这类口径。
 */
function buildClusterFallbackText(input: {
  displayName: string
  rawName: string
  tags: SemanticTagInput[]
  description?: string
  contentSnippet?: string
}): string {
  return buildSemanticText({
    displayName: input.displayName,
    rawName: input.rawName,
    tags: input.tags,
    description: input.description,
    contentSnippet: input.contentSnippet
  })
}

export interface AISchemeProvider {
  db: Database.Database
  createFromStrategy(
    workspaceId: number,
    name: string,
    strategy: string,
    source: string,
    icon?: string,
    perspective?: string
  ): Promise<VirtualDirectory>
  replaceFiles(virtualDirectoryId: number, files: VirtualDirectoryFileInput[]): Promise<void>
  get(id: number): Promise<VirtualDirectory | null>
  getDimensionGroups(options?: any, language?: string): Promise<any>
}

/** AISchemeGenerator 可注入选项（单测隔离 / 行为覆写） */
export interface AISchemeGeneratorOptions {
  /**
   * 缺失向量文件的后台队列入队器（Ticket 10）：
   * 缺省走 analysisQueueService.addItems(missingInputs, false) 低优先级静默消费；
   * 单测可注入 mock 断言入队参数。
   */
  analysisQueueEnqueuer?: (inputs: EnqueueInput[], forceReanalyze: boolean) => Promise<void>
  /** JIT 同步补全软预算（ms），缺省 60 */
  jitVectorBudgetMs?: number
  /** JIT 同步补全文件数配额，缺省 2 */
  jitVectorMaxSyncCount?: number
  /** 语义表示服务（单测隔离注入用） */
  semanticRepresentationService?: FileSemanticRepresentationService
}

export class AISchemeGenerator {
  private smartClusteringOrchestrator: SmartClusteringOrchestrator | null = null

  constructor(
    private provider: AISchemeProvider,
    private options?: AISchemeGeneratorOptions
  ) {}

  private getSmartClusteringOrchestrator(): SmartClusteringOrchestrator {
    if (!this.smartClusteringOrchestrator) {
      this.smartClusteringOrchestrator = new SmartClusteringOrchestrator({
        db: this.provider.db,
        analysisQueueEnqueuer: this.options?.analysisQueueEnqueuer,
        jitVectorBudgetMs: this.options?.jitVectorBudgetMs,
        jitVectorMaxSyncCount: this.options?.jitVectorMaxSyncCount,
        semanticRepresentationService: this.options?.semanticRepresentationService
      })
    }
    return this.smartClusteringOrchestrator
  }

  /**
   * 主动失效智能聚类会话级缓存（例如工作区文件增删或手动触发全量重建）
   */
  public invalidateSmartClusterCache(): void {
    this.smartClusteringOrchestrator?.invalidateSessionCache()
  }

  /**
   * 基于端侧稠密向量与约束层次聚类生成目录整理方案 (Issue #633 / ADR-0056 / V3 T0)
   * 纯 CPU 毫秒级运算，零显卡依赖、零 Token 消耗；核心编排已抽离至 SmartClusteringOrchestrator。
   */
  async generateHACClusterScheme(
    workspaceId: number,
    selectedFileIds?: number[],
    userPrompt?: string,
    options?: SmartClusteringOptions & { clusteringMode?: ClusteringMode }
  ): Promise<AIDirectoryStructure | null> {
    return this.getSmartClusteringOrchestrator().generateScheme(
      workspaceId,
      selectedFileIds,
      userPrompt,
      options
    )
  }

  /**
   * 获取当前选中模型的 numPredict 值
   * 优先从模型 recommendedConfig 读取，云端模式或无模型时回退到默认值
   */
  private getNumPredict(): number {
    const config = ConfigOrchestrator.getInstance()
    const aiServiceMode = config.getValue<string>('AI_SERVICE_MODE')
    // PRD-0044：SELECTED_MODEL_ID/SOURCE 配置键删除，本地模型身份真相 = 萤核AI引擎桥接快照
    const selectedModelId =
      aiServiceMode === 'cloud'
        ? (config.getValue<string>('AI_CLOUD_SELECTED_MODEL_ID') as string)
        : engineBridgeService.getSnapshot().model || ''

    if (selectedModelId) {
      let modelConfig = unifiedModelManager.getModelById(selectedModelId)
      if (!modelConfig) {
        const allModels = unifiedModelManager.getAllModels()
        modelConfig = allModels.find(m => m.id === selectedModelId || m.name === selectedModelId)
      }
      if (modelConfig?.recommendedConfig?.numPredict !== undefined) {
        return modelConfig.recommendedConfig.numPredict
      }
    }
    return 8192
  }

  /**
   * 从 AI 整理方案保存为虚拟目录
   */
  async saveFromPlan(
    workspaceId: number,
    name: string,
    structure: AIDirectoryStructure
  ): Promise<VirtualDirectory> {
    // 规格 §5.4：虚拟目录名与所有目录段落库/落盘前必须经过 Windows 路径安全清洗
    const safeVdirName = sanitizeFolderName(name, t('智能聚类整理'))
    const vd = await this.provider.createFromStrategy(
      workspaceId,
      safeVdirName,
      JSON.stringify({ summary: structure.summary }),
      'ai_skill'
    )

    const files: VirtualDirectoryFileInput[] = []
    const seenMap = new Set<string>()

    const rawDirs = structure.directories || []
    if (rawDirs.length === 0) {
      await this.provider.replaceFiles(vd.id, files)
      return vd
    }

    // 寻找保底锚点文件（用于空叶目录占位 .keep 记录）
    let anchorFile: { fileId: number; fileFingerprint: string } | undefined

    const findAnchor = (nodes: any[]) => {
      for (const n of nodes || []) {
        if (!n) continue
        const nFiles = [
          ...(Array.isArray(n.files) ? n.files : []),
          ...(Array.isArray(n.rootFiles) ? n.rootFiles : [])
        ]
        for (const f of nFiles) {
          if (typeof f === 'object' && f) {
            const fid = f.id ?? f.fileId ?? f.file_id
            const fp = f.fileFingerprint ?? f.file_fingerprint
            if (fid && fp) {
              anchorFile = { fileId: Number(fid), fileFingerprint: String(fp) }
              return
            }
          }
        }
        if (Array.isArray(n.subdirectories) && n.subdirectories.length > 0) {
          findAnchor(n.subdirectories)
          if (anchorFile) return
        }
      }
    }
    findAnchor(rawDirs)

    if (!anchorFile && this.provider.db) {
      const row = this.provider.db
        .prepare('SELECT id, file_fingerprint FROM workspace_files WHERE workspace_id = ? LIMIT 1')
        .get(workspaceId) as { id: number; file_fingerprint: string } | undefined
      if (row) {
        anchorFile = { fileId: row.id, fileFingerprint: row.file_fingerprint }
      }
    }

    // 判断是嵌套树结构 (Nested Tree) 还是扁平父子列表 (Flat List with parent pointers)
    const isNestedTree = rawDirs.some(
      d => Array.isArray((d as any).subdirectories) && (d as any).subdirectories.length > 0
    )

    let rootNodes: any[] = []
    if (isNestedTree) {
      rootNodes = rawDirs
    } else {
      // 检查是否存在通过 parent 字段关联的扁平结构 (旧 AI 规划输出)
      const hasParentPointers = rawDirs.some(
        d => Boolean(d.parent) && rawDirs.some(p => (p.id || p.name) === d.parent)
      )
      if (hasParentPointers) {
        // 将扁平结构转为嵌套树以统一递归遍历
        const nodeMap = new Map<string, any>()
        for (const d of rawDirs) {
          nodeMap.set(d.id || d.name, {
            ...d,
            subdirectories: [...((d as any).subdirectories || [])]
          })
        }
        for (const node of nodeMap.values()) {
          if (!node.parent || !nodeMap.has(node.parent)) {
            rootNodes.push(node)
          } else {
            const parent = nodeMap.get(node.parent)!
            parent.subdirectories.push(node)
          }
        }
      } else {
        rootNodes = rawDirs
      }
    }

    // 递归遍历树节点并解析各层级文件相对路径
    const traverseNode = (node: any, currentPath: string) => {
      if (!node) return
      const rawName = node.name || node.id || ''
      const safeDirName = sanitizeFolderName(rawName, DEFAULT_CLUSTER_FALLBACK_NAME).trim()
      if (!safeDirName) return

      const dirPath = currentPath ? `${currentPath}/${safeDirName}` : safeDirName
      const normalizedDirPath = dirPath.replace(/\\/g, '/').replace(/\/+/g, '/')

      const nodeFiles = [
        ...(Array.isArray(node.files) ? node.files : []),
        ...(Array.isArray(node.rootFiles) ? node.rootFiles : [])
      ]

      let validFilesCount = 0
      for (const file of nodeFiles) {
        let fileId: number | undefined
        let fileName: string | undefined
        let fileFingerprint: string | undefined

        if (typeof file === 'object' && file) {
          fileId = file.id ?? file.fileId ?? file.file_id
          fileName =
            file.name ||
            file.smartName ||
            file.smart_name ||
            (file.originalPath ? path.basename(file.originalPath) : '') ||
            (file.path ? path.basename(file.path) : '') ||
            (fileId ? `file_${fileId}` : undefined)
          fileFingerprint = file.fileFingerprint ?? file.file_fingerprint
        } else if (typeof file === 'string') {
          const foundRow = this.provider.db
            ?.prepare(
              'SELECT id, file_fingerprint FROM workspace_files WHERE workspace_id = ? AND (name = ? OR path LIKE ?) LIMIT 1'
            )
            .get(workspaceId, file, `%/${file}`) as
            { id: number; file_fingerprint: string } | undefined
          if (foundRow) {
            fileId = foundRow.id
            fileName = file
            fileFingerprint = foundRow.file_fingerprint
          }
        }

        if (fileId) {
          if (!fileFingerprint && this.provider.db) {
            const dbFile = this.provider.db
              .prepare('SELECT file_fingerprint FROM workspace_files WHERE id = ?')
              .get(fileId) as { file_fingerprint: string } | undefined
            if (dbFile) {
              fileFingerprint = dbFile.file_fingerprint
            }
          }

          if (fileFingerprint) {
            const safeName = fileName || `file_${fileId}`
            const rawRel = normalizedDirPath ? `${normalizedDirPath}/${safeName}` : safeName
            const finalRel = rawRel.replace(/\\/g, '/').replace(/\/+/g, '/')
            const key = `${fileId}::${finalRel}`
            if (!seenMap.has(key)) {
              seenMap.add(key)
              files.push({
                fileId: Number(fileId),
                fileFingerprint: String(fileFingerprint),
                relativePath: finalRel
              })
              validFilesCount++
            }
          }
        }
      }

      const subdirs = Array.isArray(node.subdirectories) ? node.subdirectories : []
      for (const sub of subdirs) {
        traverseNode(sub, normalizedDirPath)
      }

      // 空叶目录生成 .keep 占位文件，确保虚拟目录快照呈现完整目录树
      if (validFilesCount === 0 && subdirs.length === 0 && anchorFile) {
        const keepRel = `${normalizedDirPath}/.keep`
        const keepKey = `${anchorFile.fileId}::${keepRel}`
        if (!seenMap.has(keepKey)) {
          seenMap.add(keepKey)
          files.push({
            fileId: anchorFile.fileId,
            fileFingerprint: anchorFile.fileFingerprint,
            relativePath: keepRel
          })
        }
      }
    }

    for (const root of rootNodes) {
      traverseNode(root, '')
    }

    await this.provider.replaceFiles(vd.id, files)

    // V3 §5.3 (T9)：若用户勾选「新文件自动按此结构归类」，固化各叶目录 L2 归一化质心
    if ((structure as any).autoRouteEnabled && this.provider.db) {
      try {
        const config = ConfigOrchestrator.getInstance()
        const configuredProfile = config.getValue<string>('AI_EMBEDDING_PROFILE') || 'classic_light'
        const isGemma = configuredProfile.includes('gemma')
        const embeddingProfile = isGemma ? 'gemma_unified' : 'classic_light'
        const configuredDim = config.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512
        const embeddingDim = isGemma
          ? [256, 512, 768].includes(configuredDim)
            ? configuredDim
            : 512
          : 384

        const leafFpMap = new Map<string, string[]>()
        for (const f of files) {
          if (!f.relativePath || f.relativePath.endsWith('/.keep') || f.relativePath === '.keep') {
            continue
          }
          const dirPath = f.relativePath.includes('/')
            ? f.relativePath.slice(0, f.relativePath.lastIndexOf('/'))
            : f.relativePath
          if (!dirPath) continue
          const list = leafFpMap.get(dirPath) || []
          if (f.fileFingerprint) list.push(f.fileFingerprint)
          leafFpMap.set(dirPath, list)
        }

        const uniqueFps = Array.from(new Set(Array.from(leafFpMap.values()).flat()))
        if (uniqueFps.length > 0) {
          const fpToVec = new Map<string, number[]>()
          const VECTOR_CHUNK_SIZE = 200
          for (let i = 0; i < uniqueFps.length; i += VECTOR_CHUNK_SIZE) {
            const chunk = uniqueFps.slice(i, i + VECTOR_CHUNK_SIZE)
            const vecRes = await omniClient.getVectors(chunk, embeddingDim)
            for (const item of vecRes?.vectors || []) {
              if (
                item?.fileFingerprint &&
                Array.isArray(item.vector) &&
                item.vector.length === embeddingDim
              ) {
                fpToVec.set(item.fileFingerprint, item.vector)
              }
            }
          }
          const leafClusters = Array.from(leafFpMap.entries()).map(([relativePath, fps]) => ({
            relativePath,
            embeddings: fps.map(fp => fpToVec.get(fp)).filter((v): v is number[] => Boolean(v))
          }))
          saveCentroidsForVirtualDirectory(this.provider.db, {
            workspaceId,
            virtualDirectoryId: vd.id,
            leafClusters,
            embeddingProfile,
            embeddingDim,
            intentConfig: (structure as any).intentConfig ?? null,
            autoRouteEnabled: true
          })
        }
      } catch (centroidErr: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[AISchemeGenerator] 固化虚拟目录质心失败（不影响虚拟目录保存）: ${centroidErr?.message ?? centroidErr}`
        )
      }
    }

    return vd
  }

  async generateNameAndStrategyCandidates(
    workspaceId: number,
    count = 3,
    userHint?: string,
    organizeMode?: 'fast-organize' | 'fine-organize',
    /** 可选：仅限这些文件ID的数据用于构建提示词 */
    selectedFileIds?: number[]
  ): Promise<{
    candidates: Array<{
      name: string
      strategy: string
      perspective: string
      rationale: string
    }>
  }> {
    const state = await import('../../../main/state')

    let activeDirectoryContextService = state.directoryContextService
    if (!activeDirectoryContextService && state.globalLlamaIndexService) {
      activeDirectoryContextService = new DirectoryContextService(state.globalLlamaIndexService)
      if (typeof state.setDirectoryContextService === 'function') {
        state.setDirectoryContextService(activeDirectoryContextService)
      }
      logger.debug(
        LogCategory.FILE_ORGANIZATION,
        'generateNameAndStrategyCandidates 自动修复：自愈绑定 directoryContextService 成功'
      )
    }

    const directoryAnalyzer = activeDirectoryContextService?.getDirectoryAnalyzer()

    // Gathering stats for analyzer
    const allFiles = await databaseService.getFilesByWorkspaceId(workspaceId)
    // 如果提供了 selectedFileIds，仅使用勾选文件的数据构建提示词
    const selectIdSet =
      selectedFileIds && selectedFileIds.length > 0
        ? new Set(selectedFileIds.map(id => String(id)))
        : null
    const files = selectIdSet ? allFiles.filter(f => selectIdSet.has(String(f.id))) : allFiles

    const fileTypeDistribution: Record<string, number> = {}
    const sampleFileNames: string[] = []
    // 随机抽取最多 20 个文件名作为样本，避免以篇概全
    files.forEach(f => {
      const ext = path.extname(f.path).toLowerCase()
      fileTypeDistribution[ext] = (fileTypeDistribution[ext] || 0) + 1
    })
    const shuffledFiles = [...files].sort(() => 0.5 - Math.random())
    shuffledFiles.slice(0, 20).forEach(f => {
      sampleFileNames.push(f.smart_name || path.basename(f.path))
    })

    logger.debug(LogCategory.FILE_ORGANIZATION, 'DEBUG generateNameAndStrategyCandidates stats:', {
      hasDirectoryContextService: !!activeDirectoryContextService,
      hasDirectoryAnalyzer: !!directoryAnalyzer,
      filesCount: files.length,
      workspaceId
    })

    if (!directoryAnalyzer) return { candidates: [] }

    const config = ConfigOrchestrator.getInstance()
    const appLanguage = (config.getValue<string>('DEFAULT_LANGUAGE') as any) || 'zh-CN'

    // 获取维度标签树信息
    let dimensionTree: any[] = []
    let workspaceDir: any = null
    let skeletonTags: string[] = []
    try {
      workspaceDir = await databaseService.getWorkspaceDirectoryById(workspaceId)
      logger.debug(LogCategory.FILE_ORGANIZATION, '获取维度标签:', {
        workspaceId,
        workspaceDirPath: workspaceDir?.path,
        hasProviderDimensionGroups: typeof this.provider.getDimensionGroups === 'function'
      })
      if (
        workspaceDir &&
        workspaceDir.path &&
        typeof this.provider.getDimensionGroups === 'function'
      ) {
        const response = await this.provider.getDimensionGroups({
          workspaceDirectoryPath: workspaceDir.path,
          workspaceId:
            (workspaceDir as any).workspace_id ?? (workspaceDir as any).id ?? workspaceId,
          language: appLanguage
        })
        const groups = response?.groups || []

        // 如果限制了文件选择，查询这些文件实际拥有的标签，用于过滤维度标签树
        let selectedFileTagSet: Set<string> | null = null
        let selectedFileTagCodeSet: Set<string> | null = null
        if (selectIdSet && selectIdSet.size > 0) {
          const fpRows = this.provider.db
            .prepare(
              'SELECT file_fingerprint FROM workspace_files WHERE id IN (' +
                [...selectIdSet].map(() => '?').join(',') +
                ')'
            )
            .all(...[...selectIdSet]) as Array<{ file_fingerprint: string }>
          if (fpRows.length > 0) {
            const fps = fpRows.map(r => r.file_fingerprint)
            const tagRows = this.provider.db
              .prepare(
                'SELECT DISTINCT ftr.tag_code as code, COALESCE(ft.name, ftr.tag_code) as name FROM file_tag_relations ftr LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code WHERE ftr.file_fingerprint IN (' +
                  fps.map(() => '?').join(',') +
                  ')'
              )
              .all(...fps) as Array<{ code: string; name: string }>
            selectedFileTagCodeSet = new Set(tagRows.map(r => r.code).filter(Boolean))
            selectedFileTagSet = new Set(
              tagRows.map(r => {
                if (r.name && r.name.includes('.')) {
                  return getCanonicalConceptName(r.name) || r.name.split('.').pop() || r.name
                }
                return r.name
              })
            )
          }
        }

        logger.debug(LogCategory.FILE_ORGANIZATION, '维度标签结果:', {
          groupsCount: groups.length,
          tagsCount: groups.reduce((sum: number, g: any) => sum + (g.tags?.length || 0), 0),
          selectedFileTagSet: selectedFileTagSet?.size
        })
        // 过滤掉文件计数为0的标签，只保留有实际文件的标签；如有限制则只保留已勾选文件拥有的标签
        const matchesSelectedFileTag = (tag: any) => {
          if (!selectedFileTagSet && !selectedFileTagCodeSet) return true
          if (tag.code && selectedFileTagCodeSet?.has(tag.code)) return true
          if (tag.tagValue && selectedFileTagSet?.has(tag.tagValue)) return true
          return false
        }
        const tagFilter = (tag: any) => {
          if ((tag.fileCount || 0) <= 0) return false
          if (!matchesSelectedFileTag(tag)) return false
          return true
        }
        dimensionTree = groups
          .map((g: any) => ({
            d: g.name,
            t: (g.tags || [])
              .filter(tagFilter)
              .slice(0, 10)
              .map((tag: any) => ({
                v: tag.tagValue,
                c: tag.fileCount || 0
              }))
          }))
          .filter((g: any) => g.t.length > 0)

        // 计算快速整理模式下的骨架高频标签
        const totalFiles = files.length
        let n = Math.round(Math.sqrt(totalFiles))
        if (totalFiles <= 15) n = 2
        n = Math.min(30, Math.max(2, n))
        const x = Math.max(1, Math.round(n * 0.25))
        const skeletonCount = Math.max(n - x, 1)

        const allTags: Array<{ name: string; fileCount: number }> = []
        for (const g of groups) {
          if (
            (g.code &&
              (g.code === DIMENSION_CODES.DOCUMENT_QUALITY ||
                g.code === DIMENSION_CODES.FILE_QUALITY)) ||
            g.name === FILE_QUALITY_NAME ||
            g.name?.toLowerCase() === 'quality' ||
            String(g.id) === 'file_quality' ||
            String(g.id) === 'quality'
          ) {
            continue
          }
          if (g.tags) {
            for (const tagItem of g.tags) {
              if (tagItem.tagValue && (tagItem.fileCount || 0) > 0) {
                if (!matchesSelectedFileTag(tagItem)) continue
                allTags.push({
                  name: tagItem.tagValue,
                  fileCount: tagItem.fileCount
                })
              }
            }
          }
        }
        const sortedTags = allTags.sort((a, b) => b.fileCount - a.fileCount)
        skeletonTags = sortedTags.slice(0, skeletonCount).map(item => item.name)
      } else {
        logger.warn(LogCategory.FILE_ORGANIZATION, '获取维度标签失败:', {
          workspaceDir: !!workspaceDir,
          workspaceDirPath: workspaceDir?.path,
          hasProviderDimensionGroups: typeof this.provider.getDimensionGroups === 'function',
          workspaceId
        })
      }
    } catch (e) {
      logger.error(LogCategory.FILE_ORGANIZATION, '获取维度标签异常:', e)
    }

    // 构建 fileTypeDistribution 字符串，使用 Markdown 表格
    let fileTypeStr = ''
    const fileTypeEntries = Object.entries(fileTypeDistribution)
    if (fileTypeEntries.length > 0) {
      const rows = fileTypeEntries.map(([ext, count]) => `| ${ext} | ${count} |`)
      fileTypeStr = `| ${t('文件扩展名')} | ${t('文件数')} |\n| --- | --- |\n` + rows.join('\n')
    }

    // 构建维度标签树字符串，使用 Markdown 表格
    let dimensionTreeStr = ''
    if (dimensionTree.length > 0) {
      const rows: string[] = []
      for (const group of dimensionTree) {
        const dimName = group.d
        for (const tag of group.t || []) {
          rows.push(`| ${dimName} | ${tag.v} | ${tag.c} |`)
        }
      }
      if (rows.length > 0) {
        dimensionTreeStr =
          `\n| ${t('分类维度')} | ${t('标签')} | ${t('文件数')} |\n| --- | --- | --- |\n` +
          rows.join('\n')
      }
    }

    const numPredict = this.getNumPredict()
    const isLimitPredict = numPredict <= 2048
    const finalCount = isLimitPredict ? 1 : count

    const candidates = await directoryAnalyzer.analyzeForVirtualDirectoryNameCandidates(
      {
        directoryPath: workspaceDir?.path || 'Workspace',
        fileTypeDistribution: fileTypeStr as any,
        namingPatterns: [],
        languageDetected: [],
        specialFiles: [],
        fileStructure: sampleFileNames,
        dimensionTree: dimensionTreeStr,
        userHint,
        organizeMode,
        skeletonTags,
        isLimitPredict
      },
      appLanguage,
      finalCount
    )

    return candidates
  }

  async checkIsLimitPredict(): Promise<boolean> {
    const numPredict = this.getNumPredict()
    return numPredict <= 2048
  }

  private readonly rescueVectorClusterAdapter = createRescueVectorClusterAdapter()

  async reorganize(
    virtualDirectoryId: number,
    options: DirectoryReorganizeOptions
  ): Promise<DirectoryReorganizeResult> {
    const { coreEngine } = await import('../../../main/state')
    if (!coreEngine) throw new Error(t('核心引擎未初始化，请等待初始化完成后再试'))

    const { filesToOrganize, vd } = await this.prepareReorganizeData(
      virtualDirectoryId,
      options,
      virtualDirectoryId > 0 && !options.isRescue
    )

    const shouldInjectVectorCluster =
      Boolean(options.isRescue) &&
      options.enableClusterRescue !== false &&
      HAC_FEATURE_FLAGS.ENABLE_HAC_CLUSTERING

    const { modelCapabilityAdapter } = await import('../../../adapters/model-capability-adapter')
    const resolvedContextLength =
      options.contextLength ??
      (await modelCapabilityAdapter.getActualContextLimit().catch(() => undefined))

    const result = await (coreEngine as any).directoryReorganizeService.reorganize({
      ...options,
      contextLength: resolvedContextLength,
      files: filesToOrganize,
      previousNameAndStrategy: vd ? { name: vd.name, strategy: vd.strategy } : undefined,
      clusterUnclassifiedFiles:
        options.clusterUnclassifiedFiles ??
        (shouldInjectVectorCluster ? this.rescueVectorClusterAdapter : undefined)
    })

    return result
  }

  /**
   * 估算整理所需的总批次（与后端实际整理上报的 totalSteps 保持一致，不调用 AI 推理）。
   * 供整理开始前判断是否超过批次告警阈值，避免前端预估（按全部文件数）与实际批次数不一致。
   * 注意：估算阶段即使 virtualDirectoryId 为 0 也会回填标签文件，以便得到真实的骨架直出预分配数量。
   */
  async estimateReorganizeBatches(
    virtualDirectoryId: number,
    options: DirectoryReorganizeOptions
  ): Promise<number> {
    const { coreEngine } = await import('../../../main/state')
    if (!coreEngine) throw new Error(t('核心引擎未初始化，请等待初始化完成后再试'))

    const { filesToOrganize } = await this.prepareReorganizeData(virtualDirectoryId, options, true)

    return (coreEngine as any).directoryReorganizeService.estimateReorganizeBatches({
      ...options,
      files: filesToOrganize
    })
  }

  /**
   * 整理前数据准备：收集待整理文件列表，并按需将文件按标签回填到 selectedTagsTree 的骨架节点上。
   * @param backfillFiles 是否回填标签文件。正式整理与批次估算需要回填（true），预览模式不应回填（false）
   */
  private async prepareReorganizeData(
    virtualDirectoryId: number,
    options: DirectoryReorganizeOptions,
    backfillFiles: boolean
  ): Promise<{ filesToOrganize?: Array<{ id: number; name: string }>; vd: any }> {
    let filesToOrganize: Array<{ id: number; name: string }> | undefined

    // 收集文件列表
    if (options.isRescue && options.files && options.files.length > 0) {
      filesToOrganize = options.files
      logger.debug(
        LogCategory.FILE_ORGANIZATION,
        '补救整理批次，直接使用前端传入的待分类文件列表:',
        {
          filesCount: filesToOrganize.length
        }
      )
    } else if (options.files && options.files.length > 0) {
      filesToOrganize = options.files
    } else if (options.selectedFileIds && options.selectedFileIds.length > 0) {
      const dbFiles = this.provider.db
        .prepare(
          `
          SELECT wf.id, COALESCE(f.smart_name, wf.name) as name
          FROM workspace_files wf
                 JOIN files f ON wf.file_fingerprint = f.file_fingerprint
          WHERE wf.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        `
        )
        .all(JSON.stringify(options.selectedFileIds)) as any[]
      filesToOrganize = dbFiles.map(f => ({ id: f.id, name: f.name }))
    } else if (options.workspaceDirectoryPath) {
      // 预览模式：从工作目录获取所有已分析文件
      const workspaceDir = await databaseService.getWorkspaceDirectoryByPath(
        options.workspaceDirectoryPath
      )
      if (workspaceDir && workspaceDir.id) {
        const allFiles = await databaseService.getFilesByWorkspaceId(workspaceDir.id)
        const analyzedFiles = allFiles.filter(f => f.is_analyzed === 1)
        filesToOrganize = analyzedFiles.map(f => ({
          id: f.id,
          name: f.smart_name || f.name || f.path.split(/[\\/]/).pop() || ''
        }))
        logger.debug(LogCategory.FILE_ORGANIZATION, '预览模式获取文件:', {
          totalFiles: allFiles.length,
          analyzedFiles: analyzedFiles.length,
          filesToSend: filesToOrganize.length
        })
      }
    }

    // 预览模式：virtualDirectoryId = 0 时跳过VD查询
    let vd: any = null
    if (virtualDirectoryId > 0) {
      vd = await this.provider.get(virtualDirectoryId)
    }

    // 正式整理或补救整理时（backfillFiles 为 true），由于前端传进来的 selectedTagsTree 各节点的 files 数组通常为空，
    // 我们在此通过查询数据库标签，将 filesToOrganize 中的文件回填到对应的骨架标签节点上，
    // 从而保证底层 fastOrganize 的骨架直出（优先按已有标签自动归类，不经由 AI 分类）逻辑能够正常生效。
    // 在预览模式下（backfillFiles 为 false），我们不应回填文件，以保证只显示目录结构。
    if (
      backfillFiles &&
      options.selectedTagsTree &&
      Array.isArray(options.selectedTagsTree) &&
      filesToOrganize &&
      filesToOrganize.length > 0
    ) {
      const fileIds = filesToOrganize.map(f => f.id)
      const fileTagMap = new Map<number, string[]>()
      const batchSize = 500
      for (let i = 0; i < fileIds.length; i += batchSize) {
        const batchIds = fileIds.slice(i, i + batchSize)
        try {
          const relations = this.provider.db
            .prepare(
              `
              SELECT wf.id as file_id, COALESCE(ft.name, ftr.tag_code) as tag_name
              FROM file_tag_relations ftr
                     LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
                     JOIN workspace_files wf ON wf.file_fingerprint = ftr.file_fingerprint
              WHERE wf.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
            `
            )
            .all(JSON.stringify(batchIds)) as Array<{ file_id: number; tag_name: string }>

          for (const rel of relations) {
            if (!fileTagMap.has(rel.file_id)) {
              fileTagMap.set(rel.file_id, [])
            }
            let name = rel.tag_name
            if (name && name.includes('.')) {
              name = getCanonicalConceptName(name) || name.split('.').pop() || name
            }
            fileTagMap.get(rel.file_id)!.push(name)
          }
        } catch (err) {
          logger.error(LogCategory.FILE_ORGANIZATION, '回填标签树文件时查询数据库失败:', err)
        }
      }

      const backfillTree = (nodes: any[]) => {
        for (const node of nodes) {
          if (!node.name) continue

          if (!node.files) {
            node.files = []
          }

          for (const file of filesToOrganize!) {
            const fileTags = fileTagMap.get(file.id) || []
            if (fileTags.includes(node.name)) {
              const exists = node.files.some((f: any) => String(f.id) === String(file.id))
              if (!exists) {
                node.files.push({
                  id: String(file.id),
                  name: file.name
                })
              }
            }
          }

          if (node.subdirectories && node.subdirectories.length > 0) {
            backfillTree(node.subdirectories)
          }
        }
      }

      backfillTree(options.selectedTagsTree)
      logger.debug(
        LogCategory.FILE_ORGANIZATION,
        '回填标签树文件成功，已将符合标签的文件关联到骨架节点中'
      )
    }

    return { filesToOrganize, vd }
  }
}
