import Database from 'better-sqlite3'
import { AIDirectoryStructure } from '@firefly/types'
import { LogCategory, logger, SENTINEL_NAMES } from '@firefly/shared'
import { t } from '@app/languages'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import {
  omniService,
  type OmniClusterDocument,
  type OmniClusterModality,
  type OmniClusterResponse,
  type ClusteringMode
} from '../../system/omni-service'
import { omniClient, ENCODER_FILTER_GEMMA } from '../../../services/omni-client'
import {
  FileSemanticRepresentationService,
  fileSemanticRepresentationService,
  type SemanticEvidence
} from '../file-semantic-representation-service'
import {
  buildIntentAxisDirectoryTree,
  parseSmartClusterIntent,
  type IntentFileRecord
} from './smart-cluster-intent-planner'
import {
  runJitVectorCompletionGate,
  JIT_VECTOR_SYNC_BUDGET_MS,
  JIT_VECTOR_SYNC_MAX_FILES
} from './jit-vector-gate'
import type { EnqueueInput } from '../../analysis-queue-service/types'

const DEFAULT_CLUSTER_FALLBACK_NAME = SENTINEL_NAMES.UNCLASSIFIED
/** 聚类默认余弦距离切分阈值（规格 §4.3 IPC 契约） */
const HAC_DEFAULT_DISTANCE_THRESHOLD = 0.4
/** 聚类默认叶簇文件数上限（规格 §4.3 IPC 契约） */
const HAC_DEFAULT_MAX_LEAF_SIZE = 50
/** EmbeddingGemma MRL 支持的弹性维度 */
const GEMMA_MRL_DIMS = new Set([256, 512, 768])
/** 会话级 Dendrogram 缓存有效窗口（略小于 Omni 300s TTL，预留安全边界） */
const SESSION_CACHE_TTL_MS = 285_000

const FALLBACK_TOKEN_TO_MODALITY: ReadonlyMap<string, OmniClusterModality> = new Map([
  ['__fallback_image__', 'image'],
  ['__fallback_audio__', 'audio'],
  ['__fallback_video__', 'video'],
  ['__fallback_document__', 'document'],
  ['__fallback_code__', 'code'],
  ['__fallback_application__', 'application'],
  ['__fallback_mixed__', 'mixed']
])

/**
 * V3 §3.3：将 Rust 端返回的受控模态兜底枚举实时译为当前 locale 文案。
 * 严格在函数内以静态字面量调用 `t(...)`，确保切换语言即时生效且通过安全 Lint。
 */
export function resolveFallbackCategoryLabel(category?: OmniClusterModality): string {
  switch (category) {
    case 'image':
      return t('图片合集')
    case 'audio':
      return t('音频合集')
    case 'video':
      return t('视频合集')
    case 'document':
      return t('文档合集')
    case 'code':
      return t('代码合集')
    case 'application':
      return t('应用合集')
    case 'mixed':
    default:
      return t('综合文件')
  }
}

/** Rust 引擎内部结构化未归类哨兵（零自然语言硬编码，展示层统一映射） */
const RUST_UNCLASSIFIED_SENTINEL = '__UNCLASSIFIED__'

/** 全局工作区语义变更版本号（文件标签/元数据变更时递增，令所有编排器会话缓存立即失效，AC-1） */
let globalWorkspaceMutationEpoch = 0

export function notifySmartClusterWorkspaceMutated(): void {
  globalWorkspaceMutationEpoch += 1
}

export function getSmartClusterWorkspaceMutationEpoch(): number {
  return globalWorkspaceMutationEpoch
}

function resolveSegmentOrFallback(
  segment: string,
  fallbackCategory?: OmniClusterModality
): string {
  const mappedModality = FALLBACK_TOKEN_TO_MODALITY.get(segment)
  if (mappedModality) {
    return resolveFallbackCategoryLabel(mappedModality)
  }
  const isUnclassifiedSentinel =
    segment === RUST_UNCLASSIFIED_SENTINEL || segment === DEFAULT_CLUSTER_FALLBACK_NAME
  if (isUnclassifiedSentinel) {
    return fallbackCategory
      ? resolveFallbackCategoryLabel(fallbackCategory)
      : DEFAULT_CLUSTER_FALLBACK_NAME
  }
  return segment
}

/**
 * V3 §3.2 & §4.3：识别用户自然语言提示词是否显式要求按视觉/物理属性（颜色、画质、水印、横竖屏等）整理。
 * 严格遵循防误触前置词门禁：
 * 1. 先复用 `parseSmartClusterIntent(userPrompt)`，命中显式 `color` 轴时放行；
 * 2. 其他物理/视觉属性（画质、水印、横竖屏、构图、光照、景别）亦必须带显式组织引导词（按/根据/以/by 等），
 *    避免 "黑白照片"、"高清风景" 等普通主题词误开启属性标签。
 */
export function detectIncludeAttributeKeywords(
  userPrompt?: string,
  preParsedIntent?: ReturnType<typeof parseSmartClusterIntent>
): boolean {
  if (!userPrompt || !userPrompt.trim()) return false
  const parsed = preParsedIntent ?? parseSmartClusterIntent(userPrompt)
  if (parsed.axes.includes('color')) {
    return true
  }
  return /(?:按|按照|根据|以|依据|基于|分成|区分|分出|group\s+by|sort\s+by|organize\s+by|by)\s*(?:画质|清晰度|分辨率|水印|打码|横屏|竖屏|横图|竖图|画幅|构图|光照|景别|quality|resolution|watermark|portrait|landscape|aspect\s*ratio)/i.test(
    userPrompt
  )
}

export interface SmartClusteringOptions {
  distanceThreshold?: number
  maxLeafSize?: number
  maxDepth?: number
  maxRootDirectories?: number
  maxSubdirectories?: number
  similarityThreshold?: number
  /** 仅测试/内部显式覆盖；缺省读取 ConfigOrchestrator 当前档位 */
  embeddingProfile?: string
  embeddingDim?: number
  clusteringMode?: ClusteringMode
  /** V3 §3.2：显式指定是否启用视觉/物理属性标签（缺省按 userPrompt 自动探测） */
  includeAttributeKeywords?: boolean
  /** V3 §3.1：强制跳过会话缓存（例如用户手动触发全量刷新） */
  bypassSessionCache?: boolean
  /** V3 §5.2：半监督 Must-Link / Cannot-Link 约束对 */
  constraints?: {
    mustLink: Array<[string, string]>
    cannotLink: Array<[string, string]>
  }
}

export interface SmartClusteringOrchestratorDeps {
  db: Database.Database
  analysisQueueEnqueuer?: (inputs: EnqueueInput[], forceReanalyze: boolean) => Promise<void>
  jitVectorBudgetMs?: number
  jitVectorMaxSyncCount?: number
  semanticRepresentationService?: FileSemanticRepresentationService
}

interface SmartClusterSessionCache {
  sessionKey: string
  cacheKey: string
  createdAt: number
  fileMap: Map<string, Array<{ id: number; name: string; path: string }>>
  fpTagMap: Map<string, string[]>
}

type TargetFileRow = {
  id: number
  path: string
  name: string
  file_fingerprint: string
  smart_name?: string
  description?: string
  content?: Buffer | string
  ocr?: Buffer | string
  asr?: Buffer | string
  lrc?: Buffer | string
  exif?: Buffer | string
  contents_fp?: string | null
  canonical_text?: string | null
  canonical_vector_state?: string | null
  file_group?: string | null
  author?: string | null
  created_at?: string | number | null
  modified_at?: string | number | null
}

/**
 * 智能聚类编排器（T0 从 AISchemeGenerator 独立拆出）
 *
 * 职责：
 * 1. 批量采集工作区已分析文件与语义证据（含 T2 主题词/属性词分离）；
 * 2. 维护会话级 Dendrogram 缓存键（T1），仅调整相似度/深度/模式时走 O(N) 快路径，
 *    并在 Omni 返回 cacheMiss 时透明回退全量聚类；
 * 3. 执行显式整理意图轴编排或 Omni HAC 聚类，并将结果转为系统统一的 AIDirectoryStructure；
 * 4. 动态本地化兜底模态目录名（T3），零技术黑话输出。
 */
export class SmartClusteringOrchestrator {
  private sessionCache: SmartClusterSessionCache | null = null
  private requestSeq = 0
  private workspaceMutationEpoch = 0

  constructor(private readonly deps: SmartClusteringOrchestratorDeps) {}

  public invalidateSessionCache(): void {
    this.workspaceMutationEpoch += 1
    this.sessionCache = null
  }

  public bumpWorkspaceMutationEpoch(): void {
    this.workspaceMutationEpoch += 1
    this.sessionCache = null
  }

  private getSemanticRepresentationService(): FileSemanticRepresentationService {
    return (
      this.deps.semanticRepresentationService ??
      (this.deps.db
        ? new FileSemanticRepresentationService({ db: this.deps.db })
        : fileSemanticRepresentationService)
    )
  }

  async generateScheme(
    workspaceId: number,
    selectedFileIds?: number[],
    userPrompt?: string,
    options?: SmartClusteringOptions
  ): Promise<AIDirectoryStructure | null> {
    const seq = ++this.requestSeq
    try {
      // 1. 解析嵌入档位、目标维度、显式组织意图与属性标签开关（前置至 SQLite 查询前，支撑 O(N) 快路径零查库）
      const config = ConfigOrchestrator.getInstance()
      const configuredProfile =
        options?.embeddingProfile ||
        config.getValue<string>('AI_EMBEDDING_PROFILE') ||
        'classic_light'
      const isGemma = configuredProfile.includes('gemma')
      const embeddingProfile = isGemma ? 'gemma_unified' : 'classic_light'
      const configuredDim = config.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512
      const embeddingDim = isGemma
        ? options?.embeddingDim && GEMMA_MRL_DIMS.has(options.embeddingDim)
          ? options.embeddingDim
          : GEMMA_MRL_DIMS.has(configuredDim)
            ? configuredDim
            : 512
        : 384

      let distanceThreshold = options?.distanceThreshold ?? HAC_DEFAULT_DISTANCE_THRESHOLD
      if (options?.similarityThreshold !== undefined) {
        let sim = options.similarityThreshold
        if (sim > 1.0) sim /= 100
        distanceThreshold = Math.max(0.05, Math.min(0.95, 1.0 - sim))
      }

      const parsedIntent = parseSmartClusterIntent(userPrompt)
      const includeAttributeKeywords =
        options?.includeAttributeKeywords ?? detectIncludeAttributeKeywords(userPrompt, parsedIntent)
      const effectivePrompt =
        parsedIntent.residualTopic || (userPrompt && userPrompt.trim() ? userPrompt.trim() : undefined)

      // 2. V3 §3.1 / AC-1 会话级 Dendrogram 缓存快路径（基于 workspaceMutationEpoch 校验，命中时跳过 SQLite 全表查询）
      const selectedIdsKey =
        selectedFileIds && selectedFileIds.length > 0
          ? Array.from(new Set(selectedFileIds)).sort((a, b) => a - b).join(',')
          : 'ALL'
      const sessionKey = [
        workspaceId,
        selectedIdsKey,
        this.workspaceMutationEpoch,
        globalWorkspaceMutationEpoch,
        embeddingProfile,
        embeddingDim,
        includeAttributeKeywords ? 'attr1' : 'attr0',
        effectivePrompt || ''
      ].join('|')

      if (
        !parsedIntent.hasExplicitAxes &&
        !parsedIntent.hasFilters &&
        !options?.bypassSessionCache &&
        this.sessionCache &&
        this.sessionCache.sessionKey === sessionKey &&
        Date.now() - this.sessionCache.createdAt < SESSION_CACHE_TTL_MS
      ) {
        const cached = this.sessionCache
        const fastRes = await omniService.clusterDocuments({
          cacheKey: cached.cacheKey,
          distanceThreshold,
          maxLeafSize: options?.maxLeafSize ?? HAC_DEFAULT_MAX_LEAF_SIZE,
          maxDepth: options?.maxDepth,
          maxRootDirectories: options?.maxRootDirectories,
          maxSubdirectories: options?.maxSubdirectories,
          clusteringMode: options?.clusteringMode,
          includeAttributeKeywords,
          constraints: options?.constraints
        })

        // AC-1：请求乱序丢弃保护（旧请求晚于新请求返回时直接丢弃）
        if (seq !== this.requestSeq) {
          logger.debug(
            LogCategory.FILE_ORGANIZATION,
            `[HAC智能聚类] 丢弃过期快路径结果 (seq=${seq}, latest=${this.requestSeq})`
          )
          return null
        }

        if (fastRes?.success && fastRes.result) {
          logger.debug(
            LogCategory.FILE_ORGANIZATION,
            `[HAC智能聚类] 会话缓存命中 (seq=${seq}, cacheKey=${cached.cacheKey}, 耗时=${fastRes.result.durationMs}ms)`
          )
          return this.buildDirectoryStructure(fastRes.result, cached.fileMap, cached.fpTagMap)
        }

        if (fastRes?.cacheMiss) {
          logger.debug(
            LogCategory.FILE_ORGANIZATION,
            `[HAC智能聚类] 会话缓存已失效 (seq=${seq}, cacheKey=${cached.cacheKey})，透明回退全量聚类`
          )
          this.sessionCache = null
        }
      }

      // 3. 获取工作区已分析候选文件
      const targetRows = this.queryTargetRows(workspaceId, selectedFileIds)
      if (targetRows.length === 0) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] 工作区 ${workspaceId} 候选文件行数为 0 (选中 fileIds=${selectedFileIds?.length ?? '全量'})，降级回传统方案`
        )
        return null
      }

      // 4. 批量解析候选文件的语义证据（含主题词与视觉属性词分离）
      const semanticService = this.getSemanticRepresentationService()
      const evidences = await semanticService.getSemanticEvidences(
        targetRows.map(r => r.id),
        { requireVector: false }
      )
      const evidenceByFileId = new Map<number, SemanticEvidence>()
      const fpTagMap = new Map<string, string[]>()
      for (const ev of evidences) {
        evidenceByFileId.set(ev.fileId, ev)
        if (ev.fileFingerprint) {
          fpTagMap.set(ev.fileFingerprint, ev.keywords)
        }
      }

      const docs: OmniClusterDocument[] = []
      const fileMap = new Map<string, Array<{ id: number; name: string; path: string }>>()
      const seenFp = new Set<string>()

      for (const row of targetRows) {
        if (!row.file_fingerprint) continue
        const existing = fileMap.get(row.file_fingerprint) || []
        existing.push({
          id: row.id,
          name: row.smart_name || row.name,
          path: row.path
        })
        fileMap.set(row.file_fingerprint, existing)

        if (!seenFp.has(row.file_fingerprint)) {
          seenFp.add(row.file_fingerprint)
          const ev = evidenceByFileId.get(row.id)
          const keywords = ev?.keywords || []
          const attributeKeywords = ev?.attributeKeywords || []
          const hypernymPaths = ev?.hypernymPaths || []
          const rawCanonical = ev?.rawCanonicalText?.trim() || undefined
          const embeddingText = ev?.canonicalText?.trim() || undefined
          const fileCategory = ev?.fileCategory

          docs.push({
            fingerprint: row.file_fingerprint,
            embedding: [],
            keywords,
            attributeKeywords: attributeKeywords.length > 0 ? attributeKeywords : undefined,
            hypernymPaths: hypernymPaths.length > 0 ? hypernymPaths : undefined,
            embeddingText,
            canonicalText: rawCanonical,
            preferEmbeddingText: false,
            fileCategory: fileCategory || undefined
          })
        }
      }

      if (docs.length < 2) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] 候选去重文档数(${docs.length})不足（总行数 ${targetRows.length}，缺 file_fingerprint 或重复指纹），平滑回退传统方案`
        )
        return null
      }

      // 5. 异空间槽位保护 + JIT 60ms 软熔断
      await this.inlineCanonicalVectorsForMismatchedSlots(docs, embeddingProfile, embeddingDim)

      const contentsReadyFps = new Set(
        targetRows.filter(r => r.contents_fp).map(r => r.file_fingerprint)
      )
      const missingVectorDocs = docs.filter(d => !contentsReadyFps.has(d.fingerprint))
      const jitGate = await runJitVectorCompletionGate({
        missingItems: missingVectorDocs,
        completeBatch: items =>
          this.completeMissingVectorEmbeddings(items, embeddingProfile, embeddingDim),
        budgetMs: this.deps.jitVectorBudgetMs ?? JIT_VECTOR_SYNC_BUDGET_MS,
        maxSyncCount: this.deps.jitVectorMaxSyncCount ?? JIT_VECTOR_SYNC_MAX_FILES
      })

      if (jitGate.tripped) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] JIT 向量补全触发软熔断 (reason=${jitGate.reason}, elapsed=${jitGate.elapsedMs}ms, missing=${missingVectorDocs.length}, deferred=${jitGate.deferred.length})，本轮聚类仅基于已就绪向量先行渲染，保证首屏 < 100ms`
        )
        await this.enqueueMissingVectorFiles(jitGate.deferred, workspaceId)
      }

      const clusterDocs = jitGate.tripped
        ? docs.filter(d => !jitGate.deferred.some(item => item.fingerprint === d.fingerprint))
        : docs

      if (clusterDocs.length < 2) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] 剔除 JIT 熔断未就绪文件后有效文档数(${clusterDocs.length})不足 2 份，本轮聚类终止`
        )
        return null
      }

      // 6. 显式组织轴 / 前置过滤编排分支
      if (parsedIntent.hasExplicitAxes || parsedIntent.hasFilters) {
        const docByFp = new Map<string, OmniClusterDocument>()
        for (const d of clusterDocs) {
          docByFp.set(d.fingerprint, d)
        }
        const admittedFps = new Set(clusterDocs.map(d => d.fingerprint))
        const intentFiles: IntentFileRecord[] = targetRows
          .filter(r => r.file_fingerprint && admittedFps.has(r.file_fingerprint))
          .map(r => {
            const ev = evidenceByFileId.get(r.id)
            return {
              id: r.id,
              fileFingerprint: r.file_fingerprint,
              name: r.smart_name || r.name,
              rawName: r.name,
              path: r.path,
              createdAt: r.created_at,
              modifiedAt: r.modified_at,
              author: r.author,
              fileGroup: r.file_group,
              language: ev?.language || null,
              location: ev?.location || null,
              color: ev?.color || null
            }
          })

        logger.debug(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] 命中显式组织轴 [${parsedIntent.axes.join(' -> ')}], residualTopic="${parsedIntent.residualTopic || 'none'}", 文件数=${intentFiles.length}`
        )

        const axisResult = await buildIntentAxisDirectoryTree({
          intent: parsedIntent,
          files: intentFiles,
          maxDepth: options?.maxDepth ?? 3,
          maxRootDirectories: options?.maxRootDirectories ?? 20,
          maxSubdirectories: options?.maxSubdirectories ?? 12,
          runHacOnFingerprints: async (fps, hacPrompt, hacMaxDepth, hacMaxRoots) => {
            const subDocs = fps
              .map(fp => docByFp.get(fp))
              .filter((d): d is OmniClusterDocument => Boolean(d))
            if (subDocs.length < 2) return null
            const subRes = await omniService.clusterDocuments({
              documents: subDocs,
              prompt: hacPrompt,
              embeddingProfile,
              embeddingDim,
              distanceThreshold,
              maxLeafSize: options?.maxLeafSize ?? HAC_DEFAULT_MAX_LEAF_SIZE,
              maxDepth: hacMaxDepth,
              maxRootDirectories: hacMaxRoots,
              maxSubdirectories: options?.maxSubdirectories,
              clusteringMode: options?.clusteringMode,
              includeAttributeKeywords
            })
            return subRes?.success && subRes.result ? subRes.result : null
          }
        })

        if (seq !== this.requestSeq) {
          logger.debug(
            LogCategory.FILE_ORGANIZATION,
            `[HAC智能聚类] 丢弃过期显式轴编排结果 (seq=${seq}, latest=${this.requestSeq})`
          )
          return null
        }

        return {
          summary:
            axisResult.summaryOverride ||
            t('智能整理完成，共生成 {count} 个目录', {
              count: axisResult.clusterCount
            }),
          directories: axisResult.directories,
          isReadOnly: false,
          intentConfig: {
            axes: parsedIntent.axes,
            filters: parsedIntent.filters,
            residualTopic: parsedIntent.residualTopic
          }
        } as AIDirectoryStructure
      }

      // 7. 全量调用 Omni 聚类并刷新会话缓存键
      logger.debug(
        LogCategory.FILE_ORGANIZATION,
        `[HAC智能聚类] 调用聚类引擎: seq=${seq}, 文档数=${clusterDocs.length}, prompt=${userPrompt || 'none'}, profile=${embeddingProfile}, dim=${embeddingDim}, includeAttr=${includeAttributeKeywords}`
      )

      const clusterRes: OmniClusterResponse | null = await omniService.clusterDocuments({
        documents: clusterDocs,
        prompt: effectivePrompt,
        embeddingProfile,
        embeddingDim,
        distanceThreshold,
        maxLeafSize: options?.maxLeafSize ?? HAC_DEFAULT_MAX_LEAF_SIZE,
        maxDepth: options?.maxDepth,
        maxRootDirectories: options?.maxRootDirectories,
        maxSubdirectories: options?.maxSubdirectories,
        clusteringMode: options?.clusteringMode,
        includeAttributeKeywords,
        constraints: options?.constraints
      })

      if (seq !== this.requestSeq) {
        logger.debug(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] 丢弃过期全量聚类结果 (seq=${seq}, latest=${this.requestSeq})`
        )
        return null
      }

      if (!clusterRes || !clusterRes.success || !clusterRes.result) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] Omni 聚类接口调用未成功:`,
          clusterRes?.error
        )
        return null
      }

      if (clusterRes.cacheKey && !jitGate.tripped) {
        this.sessionCache = {
          sessionKey,
          cacheKey: clusterRes.cacheKey,
          createdAt: Date.now(),
          fileMap,
          fpTagMap
        }
      }

      return this.buildDirectoryStructure(clusterRes.result, fileMap, fpTagMap)
    } catch (error) {
      logger.error(LogCategory.FILE_ORGANIZATION, '[HAC智能聚类] 执行异常:', error)
      return null
    }
  }

  private queryTargetRows(workspaceId: number, selectedFileIds?: number[]): TargetFileRow[] {
    if (selectedFileIds && selectedFileIds.length > 0 && selectedFileIds.length <= 1000) {
      const placeholders = selectedFileIds.map(() => '?').join(',')
      return this.deps.db
        .prepare(`
          SELECT
            wf.id, wf.path, wf.name, wf.file_fingerprint, wf.modified_at,
            f.smart_name, f.description, f.file_group, f.author, f.created_at,
            fc.file_fingerprint AS contents_fp,
            f.canonical_text, f.canonical_vector_state,
            fc.content, fc.ocr, fc.asr, fc.lrc, fc.exif
          FROM workspace_files wf
          JOIN files f ON wf.file_fingerprint = f.file_fingerprint
          LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
          WHERE wf.workspace_id = ? AND wf.is_analyzed = 1 AND wf.id IN (${placeholders})
        `)
        .all(workspaceId, ...selectedFileIds) as TargetFileRow[]
    }

    const rows = this.deps.db
      .prepare(`
        SELECT
          wf.id, wf.path, wf.name, wf.file_fingerprint, wf.modified_at,
          f.smart_name, f.description, f.file_group, f.author, f.created_at,
          fc.file_fingerprint AS contents_fp,
          f.canonical_text, f.canonical_vector_state,
          fc.content, fc.ocr, fc.asr, fc.lrc, fc.exif
        FROM workspace_files wf
        JOIN files f ON wf.file_fingerprint = f.file_fingerprint
        LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
        WHERE wf.workspace_id = ? AND wf.is_analyzed = 1
      `)
      .all(workspaceId) as TargetFileRow[]

    const selectIdSet =
      selectedFileIds && selectedFileIds.length > 0
        ? new Set(selectedFileIds.map(id => String(id)))
        : null
    return selectIdSet ? rows.filter(r => selectIdSet.has(String(r.id))) : rows
  }

  private buildDirectoryStructure(
    result: NonNullable<OmniClusterResponse['result']>,
    fileMap: Map<string, Array<{ id: number; name: string; path: string }>>,
    fpTagMap: Map<string, string[]>
  ): AIDirectoryStructure {
    const { clusters, unclassifiedFiles, otherFiles, durationMs } = result
    const finalUnclassified = unclassifiedFiles || otherFiles || []
    logger.debug(
      LogCategory.FILE_ORGANIZATION,
      `[HAC智能聚类] 聚类计算成功: 生成簇数=${clusters.length}, 未归类=${finalUnclassified.length}, 耗时=${durationMs}ms`
    )

    // 预处理：动态本地化受控兜底令牌 + 消除镜像倒错路径
    const localizedClusters = clusters.map(cluster => {
      const localizedPath = (cluster.path || [])
        .filter(Boolean)
        .map(seg => resolveSegmentOrFallback(seg, cluster.fallbackCategory))
      const localizedFolderName = cluster.folderName
        ? resolveSegmentOrFallback(cluster.folderName, cluster.fallbackCategory)
        : cluster.fallbackCategory
          ? resolveFallbackCategoryLabel(cluster.fallbackCategory)
          : DEFAULT_CLUSTER_FALLBACK_NAME
      return {
        ...cluster,
        path: localizedPath,
        folderName: localizedFolderName
      }
    })

    const multisetMap = new Map<string, (typeof localizedClusters)[number]>()
    const preparedClusters: typeof localizedClusters = []
    for (const cluster of localizedClusters) {
      const pathFromRust = cluster.path.filter(Boolean)
      const hasMeaningfulPath =
        pathFromRust.length > 0 &&
        !pathFromRust.every(p => p === DEFAULT_CLUSTER_FALLBACK_NAME)
      const rawPath = hasMeaningfulPath
        ? pathFromRust
        : [cluster.folderName || DEFAULT_CLUSTER_FALLBACK_NAME]
      if (rawPath.length < 2) {
        preparedClusters.push(cluster)
        continue
      }
      const sortedKey = [...rawPath].sort().join('::')
      if (multisetMap.has(sortedKey)) {
        const existCluster = multisetMap.get(sortedKey)!
        existCluster.fingerprints = Array.from(
          new Set([...existCluster.fingerprints, ...cluster.fingerprints])
        )
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[HAC智能聚类] 检测到镜像倒错路径 "${rawPath.join('/')}"，已合并入主路径 "${existCluster.path.join('/')}"`
        )
      } else {
        multisetMap.set(sortedKey, cluster)
        preparedClusters.push(cluster)
      }
    }

    const dirMap = new Map<string, any>()
    const seenDirNames = new Map<string, string>()
    const usedLeafKeys = new Set<string>()

    for (const cluster of preparedClusters) {
      const kwFreq = new Map<string, number>()
      for (const fp of cluster.fingerprints) {
        const kws = fpTagMap.get(fp) || []
        for (const kw of new Set(kws)) {
          kwFreq.set(kw, (kwFreq.get(kw) || 0) + 1)
        }
      }

      const sortedKeywords = Array.from(kwFreq.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(e => e[0])

      const fallbackKeyword =
        sortedKeywords[0] ||
        (cluster.fallbackCategory
          ? resolveFallbackCategoryLabel(cluster.fallbackCategory)
          : DEFAULT_CLUSTER_FALLBACK_NAME)

      const pathFromRust = cluster.path.filter(Boolean)
      const hasMeaningfulPath =
        pathFromRust.length > 0 &&
        !pathFromRust.every(p => p === DEFAULT_CLUSTER_FALLBACK_NAME)
      const rustFolderName =
        cluster.folderName && cluster.folderName !== DEFAULT_CLUSTER_FALLBACK_NAME
          ? cluster.folderName
          : fallbackKeyword
      let clusterPath = hasMeaningfulPath ? [...pathFromRust] : [rustFolderName]

      for (let i = 0; i < clusterPath.length; i++) {
        const originalName = clusterPath[i]
        if (
          originalName === DEFAULT_CLUSTER_FALLBACK_NAME ||
          originalName === SENTINEL_NAMES.UNCLASSIFIED
        ) {
          continue
        }

        const currentPrefixKey = clusterPath.slice(0, i + 1).join('/')
        const existingKey = seenDirNames.get(originalName)

        if (existingKey && existingKey !== currentPrefixKey) {
          const ancestors = clusterPath.slice(0, i)
          const candidate = sortedKeywords.find(
            kw =>
              kw !== originalName &&
              !seenDirNames.has(kw) &&
              !ancestors.includes(kw) &&
              kw !== DEFAULT_CLUSTER_FALLBACK_NAME &&
              kw !== SENTINEL_NAMES.UNCLASSIFIED
          )

          let uniqueName: string
          if (candidate) {
            uniqueName = candidate
          } else {
            const parentName = i > 0 ? clusterPath[i - 1] : ''
            let candidateName = parentName ? `${parentName}_${originalName}` : originalName
            let ordinal = 2
            while (
              seenDirNames.has(candidateName) &&
              seenDirNames.get(candidateName) !== currentPrefixKey
            ) {
              candidateName = parentName
                ? `${parentName}_${originalName} (${ordinal})`
                : `${originalName} (${ordinal})`
              ordinal += 1
            }
            uniqueName = candidateName
          }

          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[HAC智能聚类] 目录名 "${originalName}" 在整树已有节点中已存在，消歧更名为 "${uniqueName}" (路径: ${currentPrefixKey})`
          )
          clusterPath[i] = uniqueName
        }

        seenDirNames.set(clusterPath[i], clusterPath.slice(0, i + 1).join('/'))
      }

      let leafKey = clusterPath.join('/')

      if (usedLeafKeys.has(leafKey)) {
        const parentPath = clusterPath.slice(0, -1)
        const baseLeaf = clusterPath[clusterPath.length - 1] || DEFAULT_CLUSTER_FALLBACK_NAME
        if (baseLeaf !== DEFAULT_CLUSTER_FALLBACK_NAME) {
          let ordinal = 2
          let candidateLeaf = `${baseLeaf} (${ordinal})`
          while (dirMap.has([...parentPath, candidateLeaf].join('/'))) {
            ordinal += 1
            candidateLeaf = `${baseLeaf} (${ordinal})`
          }
          const mergedPath = leafKey
          clusterPath = [...parentPath, candidateLeaf]
          leafKey = clusterPath.join('/')
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[HAC智能聚类] 多个簇派生出相同目录路径 "${mergedPath}"，已追加序号区分为 "${leafKey}"`
          )
        }
      }
      usedLeafKeys.add(leafKey)

      let currentParent = ''
      for (let i = 0; i < clusterPath.length; i++) {
        const dirName = clusterPath[i]
        const dirKey = clusterPath.slice(0, i + 1).join('/')
        if (!dirMap.has(dirKey)) {
          dirMap.set(dirKey, {
            id: dirKey,
            name: dirName,
            parent: currentParent,
            subdirectories: [],
            files: [],
            fileCount: 0
          })
        }
        currentParent = dirKey
      }

      const leafNode = dirMap.get(leafKey)!
      if (typeof cluster.cohesion === 'number' && Number.isFinite(cluster.cohesion)) {
        leafNode.cohesion = cluster.cohesion
      }
      if (Array.isArray(cluster.topReasons) && cluster.topReasons.length > 0) {
        leafNode.topReasons = cluster.topReasons
      }
      const filesInCluster: any[] = []

      for (const fp of cluster.fingerprints) {
        const fInfos = fileMap.get(fp)
        if (fInfos && fInfos.length > 0) {
          for (const fInfo of fInfos) {
            filesInCluster.push({
              id: fInfo.id,
              fileId: fInfo.id,
              fileFingerprint: fp,
              name: fInfo.name,
              smartName: fInfo.name,
              path: fInfo.path,
              originalPath: fInfo.path
            })
          }
        }
      }
      leafNode.files = [...(leafNode.files || []), ...filesInCluster]
    }

    if (finalUnclassified.length > 0) {
      const unclassifiedList: any[] = []
      for (const fp of finalUnclassified) {
        const fInfos = fileMap.get(fp)
        if (fInfos && fInfos.length > 0) {
          for (const fInfo of fInfos) {
            unclassifiedList.push({
              id: fInfo.id,
              fileId: fInfo.id,
              fileFingerprint: fp,
              name: fInfo.name,
              smartName: fInfo.name,
              path: fInfo.path,
              originalPath: fInfo.path
            })
          }
        }
      }
      if (unclassifiedList.length > 0) {
        dirMap.set('__unclassified__', {
          id: '__unclassified__',
          name: SENTINEL_NAMES.UNCLASSIFIED,
          parent: '',
          subdirectories: [],
          files: unclassifiedList,
          fileCount: unclassifiedList.length
        })
      }
    }

    const rootNodes: any[] = []
    for (const [, node] of dirMap.entries()) {
      if (!node.parent) {
        rootNodes.push(node)
      } else {
        const parentNode = dirMap.get(node.parent)
        if (parentNode) {
          if (!parentNode.subdirectories) {
            parentNode.subdirectories = []
          }
          if (!parentNode.subdirectories.some((s: any) => s.id === node.id)) {
            parentNode.subdirectories.push(node)
          }
        } else {
          rootNodes.push(node)
        }
      }
    }

    const rollupCounts = (node: any): number => {
      let count = (node.files || []).length
      if (node.subdirectories && node.subdirectories.length > 0) {
        for (const sub of node.subdirectories) {
          count += rollupCounts(sub)
        }
      }
      node.fileCount = count
      return count
    }
    for (const root of rootNodes) {
      rollupCounts(root)
    }

    return {
      summary: t('智能整理完成，共生成 {count} 个目录', {
        count: clusters.length
      }),
      directories: rootNodes,
      isReadOnly: false
    }
  }

  private async completeMissingVectorEmbeddings(
    items: OmniClusterDocument[],
    embeddingProfile: string,
    embeddingDim: number
  ): Promise<OmniClusterDocument[]> {
    const texts = items.map(
      d =>
        (d.canonicalText && d.canonicalText.trim()) ||
        (d.embeddingText && d.embeddingText.trim()) ||
        d.keywords.join(' ') ||
        d.fingerprint
    )
    try {
      const resp = await omniService.batchEmbedText(texts, {
        profile: embeddingProfile,
        dim: embeddingDim,
        timeoutMs: 2000
      })
      const completed: OmniClusterDocument[] = []
      if (resp?.vectors) {
        for (let i = 0; i < items.length; i++) {
          const vec = resp.vectors[i]
          if (vec && vec.length > 0) {
            items[i].embedding = vec
            completed.push(items[i])
          }
        }
      }
      return completed
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[HAC智能聚类] 缺失向量同步预补全失败（${items.length} 项，转后台队列处理）: ${msg}`
      )
      return []
    }
  }

  private async inlineCanonicalVectorsForMismatchedSlots(
    docs: OmniClusterDocument[],
    embeddingProfile: string,
    embeddingDim: number
  ): Promise<void> {
    if (embeddingProfile !== 'gemma_unified' || docs.length === 0) return
    const allowed = new Set<number>(ENCODER_FILTER_GEMMA)
    const CHUNK = 200
    const mismatched: OmniClusterDocument[] = []
    try {
      for (let i = 0; i < docs.length; i += CHUNK) {
        const slice = docs.slice(i, i + CHUNK)
        const resp = await omniClient.getVectors(
          slice.map(d => d.fingerprint),
          embeddingDim,
          5000
        )
        if (!resp || !Array.isArray(resp.vectors)) continue
        const encoderByFp = new Map<string, number>()
        for (const item of resp.vectors) encoderByFp.set(item.fileFingerprint, item.encoderId)
        for (const doc of slice) {
          const encoderId = encoderByFp.get(doc.fingerprint)
          if (encoderId === undefined) continue
          if (allowed.has(encoderId)) continue
          mismatched.push(doc)
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[HAC智能聚类] 槽位 encoder 探活失败，本轮跳过异空间隔离（可能混入非 gemma 向量）: ${msg}`
      )
      return
    }
    if (mismatched.length === 0) return

    try {
      const resp = await omniService.batchEmbedText(
        mismatched.map(
          d => (d.canonicalText && d.canonicalText.trim()) || d.embeddingText || d.fingerprint
        ),
        { profile: embeddingProfile, dim: embeddingDim, timeoutMs: 5000 }
      )
      if (!resp?.vectors) return
      for (let i = 0; i < mismatched.length; i++) {
        const vec = resp.vectors[i]
        if (vec && vec.length > 0) mismatched[i].embedding = vec
      }
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[HAC智能聚类] ${mismatched.length} 个文件在 ${embeddingDim}d 槽位为异空间编码器（非 gemma），已改用 canonical 文本向量参与 HAC，杜绝跨空间混算`
      )
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[HAC智能聚类] 异空间文件 canonical 向量补全失败（${mismatched.length} 个），Omni 端将回退直读: ${msg}`
      )
    }
  }

  private async enqueueMissingVectorFiles(
    deferredDocs: OmniClusterDocument[],
    workspaceId: number
  ): Promise<void> {
    try {
      const missingInputs: EnqueueInput[] = []
      for (const doc of deferredDocs) {
        const row = this.deps.db
          .prepare(
            `SELECT wf.path, wf.name, COALESCE(f.size, 0) AS size, COALESCE(f.extension, '') AS type
             FROM workspace_files wf
             JOIN files f ON wf.file_fingerprint = f.file_fingerprint
             WHERE wf.file_fingerprint = ? AND wf.workspace_id = ?
             LIMIT 1`
          )
          .get(doc.fingerprint, workspaceId) as
          | { path: string; name: string; size: number; type: string }
          | undefined
        if (!row) continue
        missingInputs.push({
          path: row.path,
          name: row.name,
          size: row.size ?? 0,
          type: row.type ?? ''
        })
      }
      if (missingInputs.length === 0) return
      const enqueuer =
        this.deps.analysisQueueEnqueuer ??
        (async (inputs: EnqueueInput[], forceReanalyze: boolean) => {
          const { analysisQueueService } = await import('../../analysis-queue-service/index')
          await analysisQueueService.addItems(inputs, forceReanalyze)
        })
      await enqueuer(missingInputs, false)
      logger.debug(
        LogCategory.FILE_ORGANIZATION,
        `[HAC智能聚类] ${missingInputs.length} 个未向量化文件已排入后台低优先级分析队列静默消费 (forceReanalyze=false)`
      )
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[HAC智能聚类] 未向量化文件后台队列入队失败: ${msg}`
      )
    }
  }
}
