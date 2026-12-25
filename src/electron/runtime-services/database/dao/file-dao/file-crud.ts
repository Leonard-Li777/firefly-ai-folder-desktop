import type { Database, Statement } from 'better-sqlite3'
import type { VideoChunkRecord } from '@firefly/types'
import {
  LogCategory,
  logger,
  cleanSmartName,
  isTagProvenanceGroup,
  TAG_PROVENANCE_GROUPS,
  getCanonicalConceptName,
  isTagAdmissible,
  normalizeFileExtension,
  filterSensitiveTagsByPolicy,
  type TagProvenanceGroup
} from '@firefly/shared'
import { getEditionPolicy } from '../../../../../shared/edition'
import { t } from '@app/languages'
import * as path from 'path'
import * as fs from 'fs'
import { AccessTimeBatchUpdater } from '../../access-time-batch-updater'
import { mergePreservedUserIgnoredExtensions } from '../../../analysis-queue-service/file-processor/omni-category'
import { ConfigOrchestrator } from '../../../../config/config-orchestrator'
import {
  isAnalyzedForMode,
  normalizeAnalysisMode,
  type AnalysisMode
} from '../../../../config/analysis-mode'
import {
  compressText,
  decompressText,
  compressJson,
  decompressJson,
  compressTextAsync,
  compressJsonAsync,
  decompressTextAsync
} from '../../../../utils/text-compressor'
import { sanitizePureFileExif } from '../../../../utils/exif-sanitizer'
import { buildPinyinIndexRow, computePinyinSrcHash } from '../../../utils/pinyin-text'
import { recordMainThreadOpDuration } from '@pro/perf/event-loop-monitor'

import {
  FileDaoSharedBase,
  readableCode,
  dimensionForCode,
  StaleWriteError,
  type BodyFtsDirtyHook,
  type FileCrudTestHooks,
  type FileDaoRuntimeHooks
} from './shared'
import { resolveUniqueSmartNameWithDb } from './smart-name-unique'
import { FtsProjectionService } from '../../fts-projection'

export { StaleWriteError }

// @pitfall: 覆写 file_group 必须经 resolveMergedFileGroupInTx 合并保留 user_ignored_extensions，且保留 user 更名后的 extension；本助手为纯 in-tx 函数，严禁内部自行 BEGIN，必须由最外层 db.transaction(fn).immediate() 驱动 | 详见 docs/specs/extension-reconciliation-omni-magika-ssot-spec.md §2.3
export function resolveMergedFileGroupInTx(
  db: Database,
  fileFingerprint: string,
  incomingFileGroupJson: string | null
): string | null {
  const existingRow = db
    .prepare('SELECT file_group FROM files WHERE file_fingerprint = ?')
    .get(fileFingerprint) as { file_group?: string | null } | undefined
  return mergePreservedUserIgnoredExtensions(
    incomingFileGroupJson,
    existingRow?.file_group,
    (side, err) => {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[扩展名校准] 合并 file_group 时检测到畸形 JSON (${side}, ${fileFingerprint}):`,
        err
      )
    }
  )
}

const MAX_EXIF_CAS_RETRIES = 2

function toComparableBuffer(val: unknown): Buffer | null {
  if (val === null || val === undefined) return null
  if (Buffer.isBuffer(val)) return val
  return Buffer.from(String(val), 'utf-8')
}

function buffersEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return a.equals(b)
}

function isDbClosedSqliteError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /database connection is not open|database is closed/i.test(msg)
}

/**
 * FileDao 基础 CRUD mixin（Ticket 10 · 大文件模块化拆分）。
 *
 * 承载文件基础 CRUD / 分析结果读写：getFileAnalysisResult、getDirectoryAnalysisResult、
 * updateFilePath、resolveUniqueSmartName、updateFileAnalysisResult。
 *
 * 全部代码自 `file-dao.ts` 原样搬移，未改动任何逻辑、命名或注释措辞。
 */
export class FileCrudMixin extends FileDaoSharedBase {
  /** Issue 03：冷正文 FTS 投影唯一入口（与拼音投影实例分离，避免继承链字段冲突） */
  private readonly bodyFtsProjection: FtsProjectionService
  /** T2：按 pathId 前置尾节点校验串行锁（Spec §2.2 / §3.2(3)） */
  private readonly inFlightUpdatesByPathId = new Map<string, Promise<void>>()
  private runtimeHooks: FileDaoRuntimeHooks | null = null
  private testHooks: FileCrudTestHooks | null = null
  private warnedMissingBodyFtsHook = false

  constructor(db: Database) {
    super(db)
    this.bodyFtsProjection = new FtsProjectionService(db)
  }

  setRuntimeHooks(hooks: FileDaoRuntimeHooks | null): void {
    this.runtimeHooks = hooks
  }

  setTestHooks(hooks: FileCrudTestHooks | null): void {
    this.testHooks = hooks
  }

  private getCurrentDbEpoch(): number {
    return this.runtimeHooks?.getDbEpoch ? this.runtimeHooks.getDbEpoch() : 0
  }

  private getCurrentBodyFtsDirtyHook(): BodyFtsDirtyHook | null {
    return this.runtimeHooks?.getBodyFtsDirtyHook ? this.runtimeHooks.getBodyFtsDirtyHook() : null
  }

  async getFileAnalysisResult(idOrPath: string | number): Promise<any> {
    // 入参非空守卫：空 ID/路径（如渲染进程在路径就绪前发起查询）直接返回 null，
    // 避免触发无效数据库查询与 "未找到文件分析结果" 告警
    if (idOrPath === undefined || idOrPath === null || idOrPath === '') {
      logger.debug(LogCategory.DATABASE_SERVICE, '文件分析结果查询入参为空，直接返回 null')
      return null
    }

    // 优先通过原生路径或 ID 查询
    const isId = typeof idOrPath === 'number' || /^\d+$/.test(String(idOrPath))
    let workspaceFile: any = null

    if (isId) {
      workspaceFile = this.db
        .prepare(
          `
        SELECT
          wf.id, wf.workspace_id, wf.file_fingerprint, wf.path, wf.name, wf.is_analyzed, wf.last_analyzed_at, wf.thumbnail_path,
          wf.created_at, wf.modified_at, wf.accessed_at
        FROM workspace_files wf
        WHERE wf.id = ?`
        )
        .get(Number(idOrPath)) as any
    } else {
      // AGENTS.md §2.5：比较层严禁路径分隔符转换，使用原生路径直查
      const nativePath = String(idOrPath)
      workspaceFile = this.db
        .prepare(
          `
        SELECT
          wf.id, wf.workspace_id, wf.file_fingerprint, wf.path, wf.name, wf.is_analyzed, wf.last_analyzed_at, wf.thumbnail_path,
          wf.created_at, wf.modified_at, wf.accessed_at
        FROM workspace_files wf
        WHERE wf.path = ?`
        )
        .get(nativePath) as any
    }

    if (!workspaceFile) {
      logger.warn(LogCategory.DATABASE_SERVICE, '未找到文件分析结果', { idOrPath })
      return null
    }

    AccessTimeBatchUpdater.getInstance().queueUpdate(workspaceFile.id, new Date().toISOString())

    let fileData: any = {}
    let fingerprint = workspaceFile.file_fingerprint

    // 指纹自愈补齐：若物理记录存在但缺少 file_fingerprint，自动根据物理文件计算真实内容哈希并关联
    if (!fingerprint && workspaceFile.path && fs.existsSync(workspaceFile.path)) {
      try {
        const { calculateFileFingerprint } = await import('@firefly/shared')
        fingerprint = await calculateFileFingerprint(workspaceFile.path)
        if (fingerprint) {
          const stats = fs.statSync(workspaceFile.path)
          const ext = normalizeFileExtension(workspaceFile.path)
          // 先确保父表 files 与 file_contents 记录存在，防止触发 SQLite 外键约束异常
          this.db
            .prepare(
              `INSERT OR IGNORE INTO files (file_fingerprint, smart_name, size, extension, created_at, modified_at, accessed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              fingerprint,
              workspaceFile.name,
              stats.size,
              ext,
              stats.birthtime.toISOString(),
              stats.mtime.toISOString(),
              stats.atime.toISOString()
            )
          this.db
            .prepare(`INSERT OR IGNORE INTO file_contents (file_fingerprint) VALUES (?)`)
            .run(fingerprint)

          this.db
            .prepare('UPDATE workspace_files SET file_fingerprint = ? WHERE id = ?')
            .run(fingerprint, workspaceFile.id)
        }
      } catch (e) {
        logger.warn(LogCategory.DATABASE_SERVICE, '自愈计算文件指纹失败:', e)
      }
    }

    if (fingerprint && !fingerprint.startsWith('temp_')) {
      const fileStmt = this.db.prepare(`
        SELECT
          f.smart_name, f.raw_smart_name, f.size, f.extension, f.file_group, f.author, f.language,
          f.is_hit, f.last_hit_at, f.description,
          fc.content, fc.multimodal_content, fc.ocr, fc.lrc, fc.asr, fc.quality_score, fc.quality_confidence, 
          fc.quality_reasoning, fc.quality_criteria, fc.grouping_reason, fc.grouping_confidence,
          fc.exif, fc.analysis_stats
        FROM files f
        LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
        WHERE f.file_fingerprint = ?`)
      const fData = fileStmt.get(fingerprint) as any
      if (fData) {
        fileData = fData
      }
    }

    // 创世 Baseline V1：以 code 自然主键 LEFT JOIN file_tags_private，彻底移除自增 id / dimension_id / tag_id 兼容分支。
    // 维度归属由单次标注关系经由的 via_parent_code 决定，无维度则为空（真根），严禁回退 parent_codes 首父。
    // 受控标签（builtin.* / omw.* / dim.xxx）不落 file_tags_private 表（file_tags_private.source CHECK 仅 expanded/user），
    // 其展示名与维度归属经主库语言分表 tag_aliases 直查解析（原 TaxonomyAliasCache 内存总线已按主设计废除），故不可使用内连接过滤。
    let tags: any[] = []
    if (fingerprint) {
      try {
        tags = this.db
          .prepare(
            `
          SELECT
            ftr.tag_code as id,
            ft.name as ft_name,
            ftr.via_parent_code,
            ftr.tag_group,
            ftr.confidence
          FROM file_tag_relations ftr
          LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
          WHERE ftr.file_fingerprint = ?
        `
          )
          .all(fingerprint) as any[]
      } catch {
        tags = []
      }
    }

    // 读侧敏感标签策略投影：search_free (l1_only) 下过滤 L2/L3/L4+ 敏感子标签，对存量老库永久兜底
    // @pitfall: perception_nsfw 启用、nsfw-l3 打包与 l1_only 写/读双侧过滤为正交策略，禁止合并或回退
    tags = filterSensitiveTagsByPolicy(tags, getEditionPolicy().getSensitiveTagPolicy(), tag => ({
      tagCode: tag.id,
      tagName: tag.ft_name,
      viaParentCode: tag.via_parent_code
    }))

    // 受控标签展示名解析与维度归属统一走工具函数（resolveDisplayName / dimensionForCode），
    // 与 getAnalyzedFilesByWorkspace、syncFTSTags 保持同一套解析语义
    const dimensionTags: { [dimensionId: string]: any[] } = {}
    tags.forEach(tag => {
      const dimId = dimensionForCode(tag.id, tag.via_parent_code || '')
      if (!dimensionTags[dimId]) dimensionTags[dimId] = []
      dimensionTags[dimId].push({
        id: tag.id,
        name: this.resolveDisplayName(tag.id, tag.ft_name)
      })
    })

    // 创世 Baseline V1 起，维度层级不再来自 file_dimensions 表（已废弃）。
    // 此处读取全部标签树节点用于对命中维度进行稳定排序。
    if (!this.dimensionsCache) {
      try {
        this.dimensionsCache = this.db
          .prepare(
            `SELECT code AS id, description
             FROM file_tags_private
             ORDER BY code ASC`
          )
          .all() as any[]
      } catch {
        // 标签树表缺失时安全降级为空集合，仅影响排序，不影响标签返回
        this.dimensionsCache = []
      }
    }
    const dimensions = this.dimensionsCache
    const sortedDimensionTags: Array<{ dimension: string; level: number; tags: any[] }> = []

    // 维度根节点按稳定顺序优先输出
    dimensions.forEach(dim => {
      if (dimensionTags[dim.id]) {
        sortedDimensionTags.push({
          dimension: dim.id,
          level: 1,
          tags: dimensionTags[dim.id]
        })
        delete dimensionTags[dim.id]
      }
    })

    // 未在标签树中登记归拢的剩余标签（如动态扩展标签）统一以 level=3 兜底输出
    Object.entries(dimensionTags).forEach(([dimId, remainingTags]) => {
      sortedDimensionTags.push({ dimension: dimId, level: 3, tags: remainingTags as any[] })
    })

    // ADR-0045：平行新增「标签来源分组」视图，**不改动** dimensionTags 的既有维度语义
    // （FileDetailsPanel 依赖 dimension === 1/2 生成虚拟路径，ai-skill-api-service 将其作为对外契约透传）。
    // 跨组与组内双重去重（以物理事实绝对覆盖律保证：user > fact > fused > visual > ai）
    // 保证同一名称或同一 code 在全局视图中唯一呈现，且事实标签绝对优先于视觉/融合/AI标签
    const groupTagRawMap = new Map<
      string,
      Array<{ id: string; name: string; confidence: number }>
    >()
    for (const tag of tags) {
      const group = typeof tag.tag_group === 'string' ? tag.tag_group : ''
      if (!isTagProvenanceGroup(group)) {
        if (group) {
          logger.debug(LogCategory.DATABASE_SERVICE, `标签来源分组非法，已跳过分组视图: ${group}`)
        }
        continue
      }
      if (!groupTagRawMap.has(group)) groupTagRawMap.set(group, [])
      groupTagRawMap.get(group)!.push({
        id: tag.id,
        name: this.resolveDisplayName(tag.id, tag.ft_name),
        confidence: typeof tag.confidence === 'number' ? tag.confidence : 1.0
      })
    }

    const SEEN_PRIORITY_ORDER: TagProvenanceGroup[] = ['user', 'fact', 'fused', 'visual', 'ai']
    const seenGlobalTagNames = new Set<string>()
    const seenGlobalTagCodes = new Set<string>()
    const deduplicatedGroupTagMap = new Map<
      string,
      Array<{ id: string; name: string; confidence: number }>
    >()

    for (const group of SEEN_PRIORITY_ORDER) {
      const rawTags = groupTagRawMap.get(group) || []
      const sorted = [...rawTags].sort((a, b) => b.confidence - a.confidence)
      const deduped: Array<{ id: string; name: string; confidence: number }> = []

      for (const t of sorted) {
        const normName = t.name.trim().toLowerCase()
        if (!normName) continue
        if (seenGlobalTagNames.has(normName) || seenGlobalTagCodes.has(String(t.id))) {
          continue
        }
        seenGlobalTagNames.add(normName)
        seenGlobalTagCodes.add(String(t.id))
        deduped.push(t)
      }

      if (deduped.length > 0) {
        deduplicatedGroupTagMap.set(group, deduped)
      }
    }

    const tagGroups = TAG_PROVENANCE_GROUPS.filter(
      group => (deduplicatedGroupTagMap.get(group)?.length ?? 0) > 0
    ).map(group => ({
      group,
      // 只聚合不排序：组顺序（按组平均置信度降序）与组内顺序均属展示规则，由属性面板决定
      tags: deduplicatedGroupTagMap.get(group) || []
    }))

    const parsedFileGroup = fileData.file_group
      ? (() => {
          try {
            return typeof fileData.file_group === 'string' &&
              (fileData.file_group.startsWith('{') || fileData.file_group.startsWith('['))
              ? JSON.parse(fileData.file_group)
              : fileData.file_group
          } catch {
            return fileData.file_group
          }
        })()
      : null
    const parsedStats = (() => {
      if (!fileData.analysis_stats) return undefined
      try {
        const stats = JSON.parse(fileData.analysis_stats)
        if (stats && typeof stats === 'object') {
          if (stats.analysis_stage === undefined) {
            stats.analysis_stage = 0
          }
          return stats
        }
      } catch (e) {
        logger.warn(LogCategory.DATABASE_SERVICE, '解析 analysis_stats 失败:', e)
      }
      return undefined
    })()

    return {
      id: workspaceFile.id,
      workspaceId: workspaceFile.workspace_id,
      path: workspaceFile.path,
      name: workspaceFile.name,
      fileFingerprint: fingerprint,
      smartName: fileData.smart_name,
      rawSmartName: fileData.raw_smart_name ?? undefined,
      size: fileData.size,
      extension: fileData.extension,
      fileGroup:
        typeof parsedFileGroup === 'object' && parsedFileGroup
          ? parsedFileGroup.group
          : parsedFileGroup,
      mimeType: parsedFileGroup?.mime_type ?? 'application/octet-stream',
      createdAt: workspaceFile.created_at,
      modifiedAt: workspaceFile.modified_at,
      accessedAt: workspaceFile.accessed_at,
      description: fileData.description,
      content: decompressText(fileData.content),
      multimodalContent: decompressText(fileData.multimodal_content),
      ocr: decompressText(fileData.ocr),
      lrc: decompressText(fileData.lrc),
      asr: decompressText(fileData.asr),
      qualityScore: fileData.quality_score,
      qualityConfidence: fileData.quality_confidence,
      qualityReasoning: fileData.quality_reasoning,
      qualityCriteria: fileData.quality_criteria
        ? JSON.parse(fileData.quality_criteria)
        : undefined,
      author: fileData.author,
      isAnalyzed: Boolean(workspaceFile.is_analyzed),
      lastAnalyzedAt: workspaceFile.last_analyzed_at,
      isHit: Boolean(fileData.is_hit),
      lastHitAt: fileData.last_hit_at ? new Date(fileData.last_hit_at) : undefined,
      analysisStats: parsedStats,
      dimensionTags: sortedDimensionTags,
      tagGroups,
      groupingReason: fileData.grouping_reason,
      groupingConfidence: fileData.grouping_confidence,
      thumbnailPath: workspaceFile.thumbnail_path,
      metadata: decompressJson(fileData.exif)
    }
  }

  async getDirectoryAnalysisResult(dirPath: string): Promise<any> {
    const dir = this.db
      .prepare(
        `
      SELECT
        id, workspace_id, path, name, context_analysis, is_analyzed, last_analyzed_at, created_at, modified_at
      FROM workspace_directories
      WHERE path = ?
    `
      )
      .get(dirPath) as any

    if (!dir) {
      logger.warn(LogCategory.DATABASE_SERVICE, `目录分析结果未找到: ${dirPath}`)
      return null
    }

    const countResult = this.db
      .prepare('SELECT COUNT(*) as count FROM workspace_files WHERE directory_id = ?')
      .get(dir.id) as { count: number }
    const analyzedCountResult = this.db
      .prepare(
        'SELECT COUNT(*) as count FROM workspace_files WHERE directory_id = ? AND is_analyzed = 1'
      )
      .get(dir.id) as { count: number }

    let parsedContext = dir.context_analysis ? JSON.parse(dir.context_analysis) : null
    try {
      const { directoryContextService } = await import('../../../../main/state')
      if (directoryContextService) {
        const effective = await directoryContextService.getEffectiveDirectoryConfig(dirPath)
        if (effective) {
          parsedContext = effective
        }
      }
    } catch (err) {
      logger.warn(LogCategory.DATABASE_SERVICE, `解析有效目录画像失败: ${dirPath}`, err)
    }

    const result = {
      id: dir.id,
      path: dir.path,
      name: dir.name,
      contextAnalysis: parsedContext,
      isAnalyzed: dir.is_analyzed === 1,
      lastAnalyzedAt: dir.last_analyzed_at,
      createdAt: dir.created_at,
      updatedAt: dir.modified_at,
      fileCount: countResult.count,
      analyzedFileCount: analyzedCountResult.count
    }

    logger.debug(
      LogCategory.DATABASE_SERVICE,
      `目录分析结果已加载: ${dirPath}, contextAnalysis: ${result.contextAnalysis ? '存在' : 'null'}, isAnalyzed: ${result.isAnalyzed}`
    )

    return result
  }

  /**
   * 处理物理文件移动后的数据库更新
   * 保持内容指纹关联，仅迁移路径实体
   */
  async updateFilePath(oldPath: string, newPath: string): Promise<void> {
    const newDir = path.dirname(newPath)

    // 查找原记录
    const wf = this.db.prepare('SELECT * FROM workspace_files WHERE path = ?').get(oldPath) as any
    if (!wf) {
      logger.warn(LogCategory.DATABASE_SERVICE, '移动文件失败：原路径记录不存在', { oldPath })
      return
    }

    // 确保新目录记录存在
    let newDirId = this.db
      .prepare('SELECT id FROM workspace_directories WHERE path = ?')
      .get(newDir) as any
    if (!newDirId) {
      // 需要在 Service 层创建目录记录，这里只记录警告
      logger.warn(LogCategory.DATABASE_SERVICE, '新路径所属目录记录不存在', { newDir })
      return
    }
    newDirId = newDirId.id

    this.db.transaction(() => {
      // 使用 UPDATE 直接修改路径，保留原记录的主键 ID 及其所有的外键依赖关系
      this.db
        .prepare(
          `
        UPDATE workspace_files 
        SET path = ?, name = ?, directory_id = ?, modified_at = ?
        WHERE path = ?
      `
        )
        .run(newPath, path.basename(newPath), newDirId, new Date().toISOString(), oldPath)
    })()
  }

  /**
   * 在指定工作区内为智能文件名解析唯一名称：
   * 查询同工作区其它文件是否已占用该 smart_name（忽略大小写），
   * 若已被占用，则在扩展名之前自动追加 " (1)"、" (2)" 等编号后缀
   * @param smartName 期望的智能文件名
   * @param excludeFingerprint 需要排除的当前文件指纹（自身不参与冲突判定）
   * @param workspaceId 工作区 ID
   */
  resolveUniqueSmartName(
    smartName: string,
    excludeFingerprint: string,
    workspaceId: number
  ): string {
    return resolveUniqueSmartNameWithDb(this.db, smartName, excludeFingerprint, workspaceId)
  }

  async updateFileAnalysisResult(pathId: string, result: any): Promise<void> {
    const lockKey = String(pathId)
    const prev = this.inFlightUpdatesByPathId.get(lockKey) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(() => this.updateFileAnalysisResultLocked(pathId, result))
    const tail = run.catch(() => {})
    this.inFlightUpdatesByPathId.set(lockKey, tail)
    try {
      return await run
    } finally {
      if (this.inFlightUpdatesByPathId.get(lockKey) === tail) {
        this.inFlightUpdatesByPathId.delete(lockKey)
      }
    }
  }

  private async updateFileAnalysisResultLocked(pathId: string, result: any): Promise<void> {
    const capturedDb = this.db
    const capturedDbEpoch = this.getCurrentDbEpoch()
    if (!capturedDb || !capturedDb.open) {
      throw new StaleWriteError('db_closed')
    }

    let initialWf:
      | { file_fingerprint: string | null; workspace_id: number | null; path?: string }
      | undefined
    try {
      initialWf = capturedDb
        .prepare('SELECT file_fingerprint, workspace_id, path FROM workspace_files WHERE id = ?')
        .get(pathId) as any
    } catch (err) {
      if (!capturedDb.open || isDbClosedSqliteError(err)) {
        throw new StaleWriteError('db_closed')
      }
      throw err
    }
    if (!initialWf) throw new Error(t('文件路径记录不存在'))

    const initialWfFingerprint = initialWf.file_fingerprint
    const fileFingerprint = result.contentHash || initialWf.file_fingerprint

    const hasContent = result.content !== undefined
    const hasMultimodal = result.multimodalContent !== undefined
    const hasOcr = (result as any).ocr !== undefined
    const hasLrc = result.lrc !== undefined
    const hasAsr = (result as any).asr !== undefined
    const hasAnyBodyField = hasContent || hasMultimodal || hasOcr || hasLrc || hasAsr
    const hasMetadata = result.metadata !== undefined

    // Step 1（事务外 · 有界 libuv 线程池）：仅对非 undefined 正文字段执行受限异步压缩，
    // 保留既有 COALESCE(?, col) 语义；EXIF CAS 重试时直接复用这 5 路已压缩 Buffer。
    const [compressedContent, compressedMultimodal, compressedOcr, compressedLrc, compressedAsr] =
      await Promise.all([
        hasContent ? compressTextAsync(result.content ?? null) : Promise.resolve(null),
        hasMultimodal ? compressTextAsync(result.multimodalContent ?? null) : Promise.resolve(null),
        hasOcr ? compressTextAsync((result as any).ocr ?? null) : Promise.resolve(null),
        hasLrc ? compressTextAsync(result.lrc ?? null) : Promise.resolve(null),
        hasAsr ? compressTextAsync((result as any).asr ?? null) : Promise.resolve(null)
      ])

    const computeCompressedExifOutsideTx = async (oldExifRaw: unknown): Promise<Buffer | null> => {
      let finalMetadata = result.metadata
      if (oldExifRaw !== null && oldExifRaw !== undefined && oldExifRaw !== '') {
        try {
          const oldExifText = await decompressTextAsync(oldExifRaw as Buffer | string)
          const oldMeta = JSON.parse(oldExifText)
          if (oldMeta && typeof oldMeta === 'object' && Object.keys(oldMeta).length > 0) {
            finalMetadata = {
              ...oldMeta,
              ...(result.metadata || {})
            }
          }
        } catch (exifErr) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[FileCrud] 解压历史 file_contents.exif 失败，跳过旧元数据合并: ${fileFingerprint}`,
            exifErr
          )
        }
      }
      if (finalMetadata && typeof finalMetadata === 'object') {
        finalMetadata = sanitizePureFileExif(finalMetadata) || {}
      }
      return compressJsonAsync(finalMetadata ?? null)
    }

    // Step 2：事务外 CAS 重试闭环（严禁在 db.transaction() 闭包内 try/catch 重试）
    let attempt = 0
    while (attempt <= MAX_EXIF_CAS_RETRIES) {
      if (
        this.db !== capturedDb ||
        !capturedDb.open ||
        this.getCurrentDbEpoch() !== capturedDbEpoch
      ) {
        throw new StaleWriteError('db_closed')
      }

      let expectedExifBuf: Buffer | null = null
      let compressedExif: Buffer | null = null
      if (hasMetadata) {
        let oldContentRow: { exif?: unknown } | undefined
        try {
          oldContentRow = capturedDb
            .prepare('SELECT exif FROM file_contents WHERE file_fingerprint = ?')
            .get(fileFingerprint) as { exif?: unknown } | undefined
        } catch (err) {
          if (!capturedDb.open || isDbClosedSqliteError(err)) {
            throw new StaleWriteError('db_closed')
          }
          throw err
        }
        expectedExifBuf = toComparableBuffer(oldContentRow?.exif)
        compressedExif = await computeCompressedExifOutsideTx(oldContentRow?.exif)
      }

      const beforeTx = this.testHooks?.beforeTx ?? this.runtimeHooks?.beforeTx
      if (beforeTx) {
        await beforeTx({ pathId: String(pathId), attempt, fileFingerprint })
      }

      if (
        this.db !== capturedDb ||
        !capturedDb.open ||
        this.getCurrentDbEpoch() !== capturedDbEpoch
      ) {
        throw new StaleWriteError('db_closed')
      }

      const dirtyHook = this.getCurrentBodyFtsDirtyHook()
      let txOutcome: 'committed' | 'row_deleted' | 'exif_mismatch' = 'committed'
      let txBodyMs = 0

      const runTx = capturedDb.transaction(() => {
        const txBodyStart = performance.now()
        try {
          // 校验 1：连接一致性与存活
          if (
            this.db !== capturedDb ||
            !capturedDb.open ||
            this.getCurrentDbEpoch() !== capturedDbEpoch
          ) {
            throw new StaleWriteError('db_closed')
          }

          // 校验 2：重查 workspace_files 行存在性与指纹一致性
          const currentWf = capturedDb
            .prepare(
              'SELECT file_fingerprint, workspace_id, path FROM workspace_files WHERE id = ?'
            )
            .get(pathId) as
            | { file_fingerprint: string | null; workspace_id: number | null; path?: string }
            | undefined
          if (!currentWf) {
            logger.debug(
              LogCategory.DATABASE_SERVICE,
              `[FileCrud] updateFileAnalysisResult 事务前记录已删除，合法放弃不复活: pathId=${pathId}`
            )
            txOutcome = 'row_deleted'
            return
          }
          if (
            currentWf.file_fingerprint !== initialWfFingerprint &&
            currentWf.file_fingerprint !== fileFingerprint
          ) {
            throw new StaleWriteError(
              'fingerprint_drifted',
              `Fingerprint drifted for pathId=${pathId}: expected=${initialWfFingerprint ?? 'null'}, current=${currentWf.file_fingerprint ?? 'null'}`
            )
          }

          // 校验 3：EXIF BLOB CAS（失配立即中止本次事务，零写入，回事务外仅重算 exif）
          if (hasMetadata) {
            const currentExifRow = capturedDb
              .prepare('SELECT exif FROM file_contents WHERE file_fingerprint = ?')
              .get(fileFingerprint) as { exif?: unknown } | undefined
            const currentExifBuf = toComparableBuffer(currentExifRow?.exif)
            if (!buffersEqual(expectedExifBuf, currentExifBuf)) {
              txOutcome = 'exif_mismatch'
              return
            }
          }

          // 智能文件名重名检测保留在事务内，彻底消除并发重名 TOCTOU
          const finalSmartName =
            result.smartName && currentWf.workspace_id
              ? this.resolveUniqueSmartName(
                  result.smartName,
                  fileFingerprint,
                  currentWf.workspace_id
                )
              : result.smartName

          const writeNameFlag = finalSmartName ? 1 : 0
          const smartNameSourceValue = finalSmartName ? (result.smartNameSource ?? null) : null
          const smartNameTemplateSourceValue = finalSmartName
            ? (result.smartNameTemplateSource ?? null)
            : null
          const isExplicitUserRename = result.smartNameSource === 'user' ? 1 : 0
          // @pitfall: 覆写 file_group 必须经 resolveMergedFileGroupInTx 合并保留 user_ignored_extensions，且保留 user 更名后的 extension | 详见 docs/specs/extension-reconciliation-omni-magika-ssot-spec.md §2.3
          const mergedFileGroup = resolveMergedFileGroupInTx(
            capturedDb,
            fileFingerprint,
            result.fileGroup ?? null
          )

          const now = new Date().toISOString()
          capturedDb
            .prepare(
              `
            INSERT INTO files (
              file_fingerprint, smart_name, raw_smart_name, smart_name_source, smart_name_template_source,
              size, extension, file_group,
              author, language, is_hit, last_hit_at, description, sync_status, created_at, modified_at, accessed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(file_fingerprint) DO UPDATE SET
              smart_name = CASE
                WHEN COALESCE(files.smart_name_source, '') = 'user' AND ? = 0 THEN files.smart_name
                ELSE COALESCE(?, files.smart_name)
              END,
              raw_smart_name = CASE
                WHEN COALESCE(files.smart_name_source, '') = 'user' AND ? = 0 THEN files.raw_smart_name
                ELSE COALESCE(?, files.raw_smart_name)
              END,
              smart_name_source = CASE
                WHEN COALESCE(files.smart_name_source, '') = 'user' AND ? = 0 THEN files.smart_name_source
                WHEN ? = 1 THEN ?
                ELSE files.smart_name_source
              END,
              smart_name_template_source = CASE
                WHEN COALESCE(files.smart_name_source, '') = 'user' AND ? = 0 THEN files.smart_name_template_source
                WHEN ? = 1 THEN ?
                ELSE files.smart_name_template_source
              END,
              size = COALESCE(?, size),
              extension = CASE
                WHEN COALESCE(files.smart_name_source, '') = 'user' AND ? = 0 THEN files.extension
                ELSE COALESCE(?, files.extension)
              END,
              file_group = COALESCE(NULLIF(?, ''), files.file_group),
              author = COALESCE(?, author),
              language = COALESCE(?, language),
              sync_status = COALESCE(?, sync_status),
              modified_at = COALESCE(?, modified_at),
              accessed_at = COALESCE(?, accessed_at),
              is_hit = COALESCE(?, is_hit),
              description = COALESCE(?, description),
              last_hit_at = CASE WHEN ? = 1 THEN ? ELSE last_hit_at END
          `
            )
            .run(
              fileFingerprint,
              finalSmartName || null,
              result.rawSmartName || null,
              smartNameSourceValue,
              smartNameTemplateSourceValue,
              result.size || 0,
              normalizeFileExtension(result.extension || (currentWf ? currentWf.path : '')),
              mergedFileGroup,
              result.author || null,
              result.language || null,
              result.isHit ? 1 : 0,
              result.isHit ? result.lastHitAt || now : null,
              result.description || null,
              result.syncStatus ?? 0,
              now,
              now,
              now,
              isExplicitUserRename,
              finalSmartName || null,
              isExplicitUserRename,
              result.rawSmartName || null,
              isExplicitUserRename,
              writeNameFlag,
              smartNameSourceValue,
              isExplicitUserRename,
              writeNameFlag,
              smartNameTemplateSourceValue,
              result.size || null,
              isExplicitUserRename,
              result.extension !== undefined ? normalizeFileExtension(result.extension) : null,
              mergedFileGroup,
              result.author || null,
              result.language || null,
              result.syncStatus ?? 0,
              result.modifiedAt || null,
              result.accessedAt || null,
              result.isHit !== undefined ? (result.isHit ? 1 : 0) : null,
              result.description || null,
              result.isHit !== undefined ? (result.isHit ? 1 : 0) : null,
              result.isHit ? result.lastHitAt || now : null
            )

          // 如果传入了新的 analysisStats，进行 fresh 与 archive 的深度合并与保存，并复用结果省略尾部二次 SELECT + JSON.parse
          let newStatsJson: string | null = null
          let resolvedStageFromMerge: number | null = null
          let resolvedCompletedModeFromMerge: AnalysisMode | undefined
          if (result.analysisStats) {
            const oldRow = capturedDb
              .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
              .get(fileFingerprint) as { analysis_stats?: string } | undefined

            let existingStats: any = {}
            if (oldRow?.analysis_stats) {
              try {
                existingStats = JSON.parse(oldRow.analysis_stats) || {}
              } catch {
                existingStats = {}
              }
            }

            const incomingStats = result.analysisStats
            const hardware = incomingStats.hardware ||
              existingStats.hardware || { platform: process.platform }
            const analysisStage = incomingStats.analysis_stage ?? existingStats.analysis_stage ?? 0
            const completedMode = normalizeAnalysisMode(
              incomingStats.completed_mode ?? existingStats.completed_mode
            )

            const existingPerf = existingStats.performance || {}
            const incomingPerf = incomingStats.performance || {}
            const incomingFresh =
              incomingPerf.fresh ||
              (incomingStats.phases
                ? {
                    accelerator: incomingStats.accelerator || 'cpu',
                    durationMs: incomingStats.durationMs || 0,
                    phases: incomingStats.phases || {},
                    stage1Breakdown: incomingStats.stage1Breakdown,
                    contentExtractionBreakdown: incomingStats.contentExtractionBreakdown,
                    model: incomingStats.model
                  }
                : undefined)

            let finalFresh =
              existingPerf.fresh ||
              (existingStats.phases
                ? {
                    accelerator: existingStats.accelerator || 'cpu',
                    durationMs: existingStats.durationMs || 0,
                    phases: existingStats.phases || {},
                    stage1Breakdown: existingStats.stage1Breakdown,
                    contentExtractionBreakdown: existingStats.contentExtractionBreakdown,
                    model: existingStats.model
                  }
                : undefined)
            let finalArchive =
              existingPerf.archive ||
              (existingStats.phases
                ? {
                    durationMs: existingStats.durationMs || 0,
                    phases: existingStats.phases || {},
                    stage1Breakdown: existingStats.stage1Breakdown,
                    contentExtractionBreakdown: existingStats.contentExtractionBreakdown,
                    model: existingStats.model
                  }
                : undefined)

            const hasCpuPhases = (item?: any) => {
              if (!item?.phases) return false
              const keys = Object.keys(item.phases)
              return keys.some(
                k =>
                  k === 'hashAndTypeIdentification' ||
                  k === 'markitdownServerExtraction' ||
                  k === 'textAndThumbnailExtractionSimple' ||
                  k === 'contentExtraction' ||
                  k.includes('Markitdown') ||
                  k.includes('内容提取') ||
                  k.includes('哈希') ||
                  k.includes('指纹')
              )
            }

            const isCpuTask = incomingFresh ? hasCpuPhases(incomingFresh) : false

            const mergeBreakdown = (base: any, incoming: any) => {
              const res = { ...(base || {}) }
              if (incoming) {
                for (const [k, v] of Object.entries(incoming)) {
                  if (v !== undefined && v !== null) {
                    res[k] = v
                  }
                }
              }
              return res
            }

            if (isCpuTask) {
              if (finalFresh) {
                const mergedArchivePhases = {
                  ...(finalArchive?.phases || {}),
                  ...(finalFresh.phases || {})
                }
                const mergedBreakdown = mergeBreakdown(
                  finalArchive?.contentExtractionBreakdown,
                  finalFresh.contentExtractionBreakdown
                )
                const mergedStage1 = mergeBreakdown(
                  finalArchive?.stage1Breakdown,
                  finalFresh.stage1Breakdown
                )
                finalArchive = {
                  accelerator: finalFresh.accelerator || finalArchive?.accelerator,
                  durationMs: (finalArchive?.durationMs || 0) + (finalFresh.durationMs || 0),
                  phases: mergedArchivePhases,
                  stage1Breakdown: Object.keys(mergedStage1).length > 0 ? mergedStage1 : undefined,
                  contentExtractionBreakdown:
                    Object.keys(mergedBreakdown).length > 0 ? mergedBreakdown : undefined,
                  model: finalFresh.model || finalArchive?.model
                }
              }
              finalFresh = incomingFresh
            } else {
              if (incomingFresh) {
                if (finalFresh) {
                  if (incomingFresh.cpuSkipped) {
                    const mergedArchivePhases = {
                      ...(finalArchive?.phases || {}),
                      ...(finalFresh.phases || {})
                    }
                    const mergedBreakdown = mergeBreakdown(
                      finalArchive?.contentExtractionBreakdown,
                      finalFresh.contentExtractionBreakdown
                    )
                    const mergedStage1 = mergeBreakdown(
                      finalArchive?.stage1Breakdown,
                      finalFresh.stage1Breakdown
                    )
                    finalArchive = {
                      accelerator: finalFresh.accelerator || finalArchive?.accelerator,
                      durationMs: (finalArchive?.durationMs || 0) + (finalFresh.durationMs || 0),
                      phases: mergedArchivePhases,
                      stage1Breakdown:
                        Object.keys(mergedStage1).length > 0 ? mergedStage1 : undefined,
                      contentExtractionBreakdown:
                        Object.keys(mergedBreakdown).length > 0 ? mergedBreakdown : undefined,
                      model: finalFresh.model || finalArchive?.model
                    }
                    finalFresh = incomingFresh
                  } else {
                    const mergedFreshPhases = {
                      ...(finalFresh.phases || {}),
                      ...(incomingFresh.phases || {})
                    }
                    const mergedBreakdown = mergeBreakdown(
                      finalFresh.contentExtractionBreakdown,
                      incomingFresh.contentExtractionBreakdown
                    )
                    const mergedStage1 = mergeBreakdown(
                      finalFresh.stage1Breakdown,
                      incomingFresh.stage1Breakdown
                    )
                    const freshSumMs = Object.values(mergedFreshPhases).reduce(
                      (sum: number, v: any) => sum + (Number(v) || 0),
                      0
                    )
                    finalFresh = {
                      accelerator: incomingFresh.accelerator || finalFresh.accelerator,
                      durationMs: freshSumMs,
                      phases: mergedFreshPhases,
                      stage1Breakdown:
                        Object.keys(mergedStage1).length > 0 ? mergedStage1 : undefined,
                      contentExtractionBreakdown:
                        Object.keys(mergedBreakdown).length > 0 ? mergedBreakdown : undefined,
                      model: incomingFresh.model || finalFresh.model
                    }
                  }
                } else {
                  finalFresh = incomingFresh
                }
              }
            }

            if (finalFresh) {
              const mergedArchivePhases = {
                ...(finalArchive?.phases || {}),
                ...(finalFresh.phases || {})
              }
              const mergedBreakdown = mergeBreakdown(
                finalArchive?.contentExtractionBreakdown,
                finalFresh.contentExtractionBreakdown
              )
              const mergedStage1 = mergeBreakdown(
                finalArchive?.stage1Breakdown,
                finalFresh.stage1Breakdown
              )
              finalArchive = {
                accelerator: finalFresh.accelerator || finalArchive?.accelerator,
                durationMs: Math.max(finalArchive?.durationMs || 0, finalFresh.durationMs || 0),
                phases: mergedArchivePhases,
                stage1Breakdown: Object.keys(mergedStage1).length > 0 ? mergedStage1 : undefined,
                contentExtractionBreakdown:
                  Object.keys(mergedBreakdown).length > 0 ? mergedBreakdown : undefined,
                model: finalFresh.model || finalArchive?.model
              }
            }

            if (finalFresh) delete finalFresh.cpuSkipped

            const finalStatsObj: Record<string, any> = {
              hardware,
              analysis_stage: analysisStage,
              performance: {
                fresh: finalFresh,
                archive: finalArchive
              }
            }
            if (completedMode) {
              finalStatsObj.completed_mode = completedMode
            }
            const attemptedEmpty = incomingStats.attempted_empty ?? existingStats.attempted_empty
            if (attemptedEmpty !== undefined) {
              finalStatsObj.attempted_empty = attemptedEmpty
            }
            const incomingEpoch =
              typeof incomingStats.retag_epoch === 'number' &&
              Number.isFinite(incomingStats.retag_epoch)
                ? incomingStats.retag_epoch
                : 0
            const existingEpoch =
              typeof existingStats.retag_epoch === 'number' &&
              Number.isFinite(existingStats.retag_epoch)
                ? existingStats.retag_epoch
                : 0
            const maxRetagEpoch = Math.max(incomingEpoch, existingEpoch)
            if (maxRetagEpoch > 0) {
              finalStatsObj.retag_epoch = maxRetagEpoch
            }
            const mergedAppliedCapabilities =
              incomingStats.appliedCapabilities || existingStats.appliedCapabilities
                ? {
                    ...(existingStats.appliedCapabilities &&
                    typeof existingStats.appliedCapabilities === 'object'
                      ? existingStats.appliedCapabilities
                      : {}),
                    ...(incomingStats.appliedCapabilities &&
                    typeof incomingStats.appliedCapabilities === 'object'
                      ? incomingStats.appliedCapabilities
                      : {})
                  }
                : undefined
            if (mergedAppliedCapabilities && Object.keys(mergedAppliedCapabilities).length > 0) {
              finalStatsObj.appliedCapabilities = mergedAppliedCapabilities
            }

            newStatsJson = JSON.stringify(finalStatsObj)
            resolvedStageFromMerge = Number(analysisStage ?? 0)
            resolvedCompletedModeFromMerge = completedMode
          }

          const clearQuality = result.clearQuality === true
          const clearQualityFlag = clearQuality ? 1 : 0
          const qualityScoreVal = clearQuality ? null : (result.qualityScore ?? null)
          const qualityConfidenceVal = clearQuality ? null : (result.qualityConfidence ?? null)
          const qualityReasoningVal = clearQuality ? null : (result.qualityReasoning ?? null)
          const qualityCriteriaVal = clearQuality
            ? null
            : result.qualityCriteria
              ? JSON.stringify(result.qualityCriteria)
              : null

          capturedDb
            .prepare(
              `
            INSERT INTO file_contents (
              file_fingerprint, content, multimodal_content, ocr, lrc, asr, exif, analysis_stats,
              quality_score, quality_confidence, quality_criteria, quality_reasoning,
              grouping_reason, grouping_confidence, meta
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(file_fingerprint) DO UPDATE SET
              content = COALESCE(?, content),
              multimodal_content = COALESCE(?, multimodal_content),
              ocr = COALESCE(?, ocr),
              lrc = COALESCE(?, lrc),
              asr = COALESCE(?, asr),
              exif = COALESCE(?, exif),
              quality_score = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, quality_score) END,
              quality_confidence = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, quality_confidence) END,
              quality_reasoning = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, quality_reasoning) END,
              quality_criteria = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, quality_criteria) END,
              grouping_reason = COALESCE(?, grouping_reason),
              grouping_confidence = COALESCE(?, grouping_confidence),
              meta = COALESCE(?, meta),
              analysis_stats = COALESCE(?, analysis_stats)
          `
            )
            .run(
              fileFingerprint,
              compressedContent,
              compressedMultimodal,
              compressedOcr,
              compressedLrc,
              compressedAsr,
              compressedExif,
              newStatsJson || (result.analysisStats ? JSON.stringify(result.analysisStats) : null),
              qualityScoreVal,
              qualityConfidenceVal,
              qualityCriteriaVal,
              qualityReasoningVal,
              result.groupingReason ?? null,
              result.groupingConfidence ?? null,
              (result as any).meta ? JSON.stringify((result as any).meta) : '{}',
              compressedContent,
              compressedMultimodal,
              compressedOcr,
              compressedLrc,
              compressedAsr,
              compressedExif,
              clearQualityFlag,
              qualityScoreVal,
              clearQualityFlag,
              qualityConfidenceVal,
              clearQualityFlag,
              qualityReasoningVal,
              clearQualityFlag,
              qualityCriteriaVal,
              result.groupingReason ?? null,
              result.groupingConfidence ?? null,
              (result as any).meta ? JSON.stringify((result as any).meta) : null,
              newStatsJson || (result.analysisStats ? JSON.stringify(result.analysisStats) : null)
            )

          // 冷正文 FTS：若未注册异步脏指纹钩子则回落同步直写（兼容直连 FileDao 单测与启动早期兜底）
          if (!dirtyHook) {
            if (this.runtimeHooks?.getBodyFtsDirtyHook && !this.warnedMissingBodyFtsHook) {
              this.warnedMissingBodyFtsHook = true
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                '[FileCrud] 未注册冷正文 FTS 脏指纹钩子，本次回落同步直写 files_body_fts'
              )
            }
            if (hasAnyBodyField) {
              const needsExisting =
                result.content === undefined ||
                result.multimodalContent === undefined ||
                (result as any).ocr === undefined ||
                result.lrc === undefined ||
                (result as any).asr === undefined
              const existingBodyRow = needsExisting
                ? (capturedDb
                    .prepare(
                      'SELECT content, multimodal_content, ocr, lrc, asr FROM file_contents WHERE file_fingerprint = ?'
                    )
                    .get(fileFingerprint) as
                    | {
                        content?: Buffer | string | null
                        multimodal_content?: Buffer | string | null
                        ocr?: Buffer | string | null
                        lrc?: Buffer | string | null
                        asr?: Buffer | string | null
                      }
                    | undefined)
                : undefined
              this.bodyFtsProjection.syncBodyFtsByFingerprint(fileFingerprint, {
                content:
                  result.content !== undefined
                    ? (result.content ?? '')
                    : decompressText(existingBodyRow?.content),
                multimodalContent:
                  result.multimodalContent !== undefined
                    ? (result.multimodalContent ?? '')
                    : decompressText(existingBodyRow?.multimodal_content),
                ocr:
                  (result as any).ocr !== undefined
                    ? ((result as any).ocr ?? '')
                    : decompressText(existingBodyRow?.ocr),
                lrc:
                  result.lrc !== undefined
                    ? (result.lrc ?? '')
                    : decompressText(existingBodyRow?.lrc),
                asr:
                  (result as any).asr !== undefined
                    ? ((result as any).asr ?? '')
                    : decompressText(existingBodyRow?.asr)
              })
            }
          }

          // 复用事务内最新 analysisStats，仅在未传入 analysisStats 时回读一次
          let currentStage = 0
          let currentCompletedMode: AnalysisMode | undefined
          if (resolvedStageFromMerge !== null) {
            currentStage = resolvedStageFromMerge
            currentCompletedMode = resolvedCompletedModeFromMerge
          } else {
            try {
              const row = capturedDb
                .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
                .get(fileFingerprint) as { analysis_stats?: string } | undefined
              if (row?.analysis_stats) {
                const stats = JSON.parse(row.analysis_stats)
                currentStage = Number(stats?.analysis_stage ?? 0)
                currentCompletedMode = normalizeAnalysisMode(stats?.completed_mode)
              }
            } catch {
              currentStage = 0
              currentCompletedMode = undefined
            }
          }

          const isTargetStageReached = isAnalyzedForMode({
            stage: currentStage,
            completedMode: currentCompletedMode,
            mode: normalizeAnalysisMode(result.analysisMode)
          })

          capturedDb
            .prepare(
              `
            UPDATE workspace_files SET 
              file_fingerprint = ?,
              status = 1,
              is_analyzed = CASE WHEN ? = 1 THEN 1 ELSE is_analyzed END,
              last_analyzed_at = ?,
              thumbnail_path = COALESCE(?, thumbnail_path),
              modified_at = COALESCE(?, modified_at),
              accessed_at = COALESCE(?, accessed_at)
            WHERE id = ?
          `
            )
            .run(
              fileFingerprint,
              isTargetStageReached ? 1 : 0,
              new Date().toISOString(),
              result.thumbnailPath || null,
              result.modifiedAt || null,
              result.accessedAt || null,
              pathId
            )
          txOutcome = 'committed'
        } finally {
          txBodyMs = performance.now() - txBodyStart
        }
      })

      const txTotalStart = performance.now()
      try {
        runTx.immediate()
      } catch (err) {
        if (err instanceof StaleWriteError) {
          throw err
        }
        if (!capturedDb.open || isDbClosedSqliteError(err)) {
          throw new StaleWriteError('db_closed')
        }
        throw err
      }
      const txTotalMs = performance.now() - txTotalStart
      const txCommitMs = Math.max(0, txTotalMs - txBodyMs)

      const outcome = txOutcome as 'committed' | 'row_deleted' | 'exif_mismatch'
      if (outcome === 'row_deleted') {
        return
      }

      if (outcome === 'exif_mismatch') {
        attempt += 1
        if (attempt > MAX_EXIF_CAS_RETRIES) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[FileCrud] updateFileAnalysisResult EXIF BLOB CAS 重试耗尽 (pathId=${pathId}, fp=${fileFingerprint}, attempts=${attempt})`
          )
          throw new StaleWriteError(
            'cas_exhausted',
            `EXIF CAS retry exhausted after ${MAX_EXIF_CAS_RETRIES} retries for pathId=${pathId}`
          )
        }
        continue
      }

      recordMainThreadOpDuration('file_crud.update_analysis.tx_body', txBodyMs)
      recordMainThreadOpDuration('file_crud.update_analysis.tx_commit', txCommitMs)
      recordMainThreadOpDuration('file_crud.update_analysis.tx_total', txTotalMs)

      // Step 3（事务提交后 · 依赖反转）：仅当 5 个正文字段至少有 1 项 !== undefined 时通知脏指纹
      if (dirtyHook && hasAnyBodyField) {
        dirtyHook(fileFingerprint, capturedDbEpoch)
      }
      return
    }
  }
}
