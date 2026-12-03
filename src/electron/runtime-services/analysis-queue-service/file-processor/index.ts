import {
  AnalysisQueueItem,
  LanguageCode,
  MagikaFileCategory as MagikaCategory,
  MarkitdownBenchmark,
  SmartNameSource,
  Stage1Benchmark,
  UserTier
} from '@firefly/types'
import {
  LogCategory,
  logger,
  PerformanceTimer,
  computeVideoVisualParamsHash,
  isVideoSegmentReusable,
  resolveVideoDurationSec,
  computeFreeVideoAnalyzeCapSec,
  buildVideoSegmentWindows,
  FileCategory,
  getFileCategory,
  isCategory,
  BROWSER_NATIVE_IMAGE_EXTS,
  isDecodableImage,
  isTestEnvironment,
  shouldSkipAIServiceInTest,
  applyMarkitdownBenchmark,
  extractMarkitdownBenchmark,
  calculateFileFingerprint,
  cleanSmartName,
  isSmartNameCopied,
  createSecretHmac,
  toBase62,
  isGibberishOcrText,
  isTagProvenanceGroup,
  isTagAdmissible,
  isTrustworthyMaterializedCodePath,
  getCanonicalConceptName,
  resolveRuntimeMaterializedPath,
  ensureTagPath,
  CONTROLLED_CONCEPTS,
  normalizeLangCode,
  normalizeFileExtension,
  safeTruncateUtf8Bytes
} from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { lockWorkspaceAnalysisContext } from '../../system/workspace-analysis-context'
import { moduleHibernationCoordinator } from '../../hibernation/module-hibernation-coordinator'
import {
  resolveAnalysisMode,
  resolveEffectiveAnalysisMode,
  isAiStageEnabled,
  isAnalysisComplete,
  isStageSufficientForMode,
  resolveAchievedStage,
  getCpuTargetStage,
  getAiTargetStage,
  type AnalysisMode
} from '../../../config/analysis-mode'
import { engineBridgeService } from '../../engine-bridge'
import { databaseService } from '../../database/database-service'
import { FtsProjectionService } from '../../database/fts-projection'
import { ConfigDbManager } from '../../config/config-db-manager'
import { resolveAnalysisTimeoutBudget } from '../../system/analysis-timeout-policy'
import {
  runVideoPerceiveWithDegradedRetry,
  serializeVideoDegradedMetadata,
  type VideoDegradedRecord
} from './video-degraded-state-machine'
import { shouldPersistStage2TagsBeforePhaseReturn } from './stage2-tag-persistence-policy'
import { quotaChecker } from '../../user-tier/quota-checker-proxy'
import { userTierService } from '../../user-tier/user-tier-service'
import { magikaService } from '../../system/magika-service'
import {
  fileAnalysisService,
  getMimeType,
  FileProcessorService,
  DimensionAnalyzer,
  TextFileProcessor,
  hasSubstantiveContent,
  type FileInfoInput
} from '@firefly/core-engine'
import { executeProPreflightAsync, executeProTagReconciliation } from '@pro'
import { preResolveAndReconcileTags } from './pre-resolve-candidates'
import { loadIgnoreRules, shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import { omniService } from '../../system/omni-service'
import { omniClient } from '../../../services/omni-client'
import { modularResourceService } from '../../system/modular-resource-service'
import { thumbnailService } from '../../filesystem/thumbnail-service'
import { anydocService, AnydocAsset, AnydocResult } from '../../system/anydoc-service'
import { cloudAnalysisService } from '@firefly/server'
import { cloudSyncWorker } from '../../ai/cloud-sync-worker'
import { IErrorRecoveryConfig } from '../types'
import { t } from '@app/languages'
import { compressText, compressJson, decompressText } from '../../../utils/text-compressor'
import {
  extractPerceptionSnapshot,
  mergePerceptionIntoContentMeta,
  readPerceptionFromContentMeta,
  sanitizePureFileExif,
  stripAnalysisFieldsInPlace
} from '../../../utils/exif-sanitizer'
import fs from 'node:fs'
import path from 'node:path'

import { saveCloudResult } from './save-cloud-result'
import { queueFtsSync } from '../fts-sync-hooks'
import { handleEmptyFile } from './handle-empty-file'
import { processLocalAnalysis } from './process-local-analysis'
import {
  classifyAnalysisError,
  classifyVisualPerceptionError,
  tagErrorPhase,
  createTimeoutError,
  isTransientInfraError
} from './analysis-error-classifier'
import { OmniPerceptionHttpError } from '../../system/omni-service/types'
import { visualTaggerCoordinator } from '../visual-tagger-coordinator'
import { processQuickNameAnalysis } from './process-quick-name-analysis'
import { saveLocalAnalysisResult } from './save-local-cache-result'
import { resolveFileDescription } from './resolve-file-description'
import { NamingDSLEngine } from '../../filesystem/naming-dsl-engine'
// 工单 05：五条 completed 终态统一接入 canonical 语义文本/向量固化
import { solidifyCanonicalForTerminal } from '../canonical-text-service'
// 大文件拆分（工单 04）：类外自包含辅助函数原样搬移至子文件，本地导入并 re-export 保持导出兼容
import { resolveOmniMagikaCategory } from './omni-category'
import {
  getFileStageFromDB,
  getFileAnalysisStateFromDB,
  checkBasicDataCompleteness
} from './db-analysis-state'
import { bumpRetagEpoch, validateRetagEpochStrict } from './stage-reuse-planner'
import {
  persistOmniVectors,
  cleanupOrphanedVideoChunks,
  cleanupOrphanedVideoChunksDiff
} from './omni-vector-persistence'
import { getFallbackLyrics } from './fallback-lyrics'

export {
  resolveOmniMagikaCategory,
  getFileStageFromDB,
  getFileAnalysisStateFromDB,
  checkBasicDataCompleteness,
  persistOmniVectors,
  cleanupOrphanedVideoChunks,
  getFallbackLyrics
}
export type { OmniVectorPersistenceParams } from './omni-vector-persistence'
export type { BasicDataCompletenessResult } from './db-analysis-state'

/**
 * Stage 1~2（CPU 阶段）执行结果判别联合类型
 * - proceed：CPU 阶段完成或已复用跳过，可安全推进至 Stage 3~4 能力租约与 AI 推理；
 * - terminal：本文件已在 CPU 阶段落入终态（缓存命中 / 简单模式已固化 / 空文件 / 失败 / 跳过），
 *   外层 Worker 严禁再进入 GPU 或 completeAsCpuOnly 覆盖终态。
 */
export type CpuPhaseOutcome =
  | { outcome: 'proceed'; fingerprint: string; cpuSkipped: boolean }
  | {
      outcome: 'terminal'
      terminalKind: 'cache_hit' | 'simple' | 'empty' | 'failed' | 'skipped'
    }

/**
 * CPU 阶段耗时登记表（item.id → 毫秒）
 *
 * 并行流水线里 CPU 提取与 GPU 推理是**两次** processFile 调用，各自新建 PerformanceTimer
 * （计时起点是各自阶段开始）。AI 阶段要按「单文件总预算 − 已用」收紧超时，就必须补上
 * CPU 阶段（含视频向量 + ASR）已经花掉的时间，否则单文件最坏耗时会是两段各自的上限之和。
 */
const cpuPhaseElapsedMs = new Map<number, number>()

/**
 * @firecrawl/anydoc 支持的文档格式扩展名（小写）
 * 参考 anydoc 文档：Word / PowerPoint / Excel / OpenDocument / RTF / EPUB / CSV / PDF
 * 其它类型（如 .lnk 快捷方式、应用、音视频、压缩包等）anydoc 不支持，
 * 直接跳过 anydoc 提取，避免无效调用与 unsupported 报错
 */
const ANYDOC_SUPPORTED_EXTS = new Set([
  '.doc',
  '.docx',
  '.docm',
  '.ppt',
  '.pps',
  '.pot',
  '.pptx',
  '.pptm',
  '.ppsx',
  '.ppsm',
  '.xls',
  '.xlsx',
  '.xlsm',
  '.xlsb',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.epub',
  '.csv',
  '.pdf'
])

/**
 * 归一化 Magika 分类值为 `/api/text/tag` 契约认可的 mediaKind
 */
function resolveRetagMediaKind(
  fileGroup: unknown
): 'image' | 'video' | 'audio' | 'document' | 'text' | 'code' | undefined {
  const raw =
    typeof fileGroup === 'string'
      ? fileGroup
      : fileGroup && typeof fileGroup === 'object'
        ? (fileGroup as { group?: string; label?: string }).group ||
          (fileGroup as { label?: string }).label
        : undefined
  const g = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (
    g === 'image' ||
    g === 'video' ||
    g === 'audio' ||
    g === 'document' ||
    g === 'text' ||
    g === 'code'
  ) {
    return g
  }
  return undefined
}

/**
 * 文件处理类
 * 处理单个文件的分析、缓存匹配和落库
 */

function notifyFileAnalysisUpdated(
  filePath: string,
  fileFingerprint: string,
  source: string,
  status = 'completed'
): void {
  try {
    const { BrowserWindow } = require('electron')
    const windows = BrowserWindow.getAllWindows()
    if (windows && windows.length > 0) {
      windows.forEach((win: any) => {
        if (!win.isDestroyed()) {
          win.webContents.send('file-analysis-updated', {
            filePath,
            fileFingerprint,
            source,
            status
          })
        }
      })
    }
  } catch (err) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      '[分析队列] 广播 file-analysis-updated 失败(非致命):',
      err
    )
  }
}

function createRetagCompletedHandler(filePath: string, fileFingerprint: string) {
  return (outcome: any) => {
    if (outcome && outcome.tags && outcome.tags.length > 0) {
      try {
        queueFtsSync(fileFingerprint)
      } catch (err) {
        logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 返送打标后同步 FTS 失败:', err)
      }
      notifyFileAnalysisUpdated(filePath, fileFingerprint, 'retag', 'completed')
    }
  }
}

/** 当前是否已安装可用 AI 引擎（唯一事实源，仅信 hasInstalledEngines，移除 backend/model 启发式防止冷启 stopped 被误降 simple）。 */
function getHasInstalledAiEngine(): boolean {
  const aiServiceMode =
    ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE') ?? 'local'
  return aiServiceMode === 'local' ? engineBridgeService.hasInstalledEngines !== false : true
}

/**
 * 获取当前能力感知型有效分析模式
 */
function getEffectiveAnalysisMode(): AnalysisMode {
  return resolveEffectiveAnalysisMode(getHasInstalledAiEngine())
}

function buildAppliedCapabilities(params: {
  ocrModelSize: 'tiny' | 'small'
  asrEffectivelyEnabled: boolean
  enableOfficeCover: boolean
  analysisStage: number
  isImage: boolean
  isVideo: boolean
  videoVisualAnalysisEnabled: boolean
  nsfwEffectivelyEnabled: boolean
}) {
  const embeddingProfile =
    ConfigOrchestrator.getInstance().getValue<string>('AI_EMBEDDING_PROFILE') || 'gemma_unified'
  const visualTagsApplied = params.isImage || (params.isVideo && params.videoVisualAnalysisEnabled)
  return {
    ocrSize: params.ocrModelSize,
    asrApplied: params.asrEffectivelyEnabled,
    officeCoverApplied: params.enableOfficeCover,
    analysisStage: params.analysisStage,
    visualTagsApplied,
    nsfwApplied: params.nsfwEffectivelyEnabled && visualTagsApplied,
    embeddingProfile
  }
}

export class FileProcessor {
  private mockData: any = null
  private selectWorkspaceFileStmt: any = null
  private insertFileStmt: any = null
  private insertWorkspaceFileStmt: any = null
  /** 已缓存语句所绑定的数据库连接；语言切换会重建数据库，连接变化时必须重新 prepare */
  private currentDb: any = null
  /** Wave 2 批次级快照缓存（5s TTL），避免单文件循环重复拉取会员等级与解析忽略规则 */
  private cachedIsFreeUser: { value: boolean; at: number } | null = null
  private cachedIgnoreRules: { value: ReturnType<typeof loadIgnoreRules>; at: number } | null = null

  private async getCachedIsFreeUser(): Promise<boolean> {
    const now = Date.now()
    if (this.cachedIsFreeUser && now - this.cachedIsFreeUser.at < 5_000) {
      return this.cachedIsFreeUser.value
    }
    let isFree = false
    try {
      const tierProfile = await userTierService.getProfile()
      isFree = tierProfile.tier === UserTier.FREE
    } catch {
      // 未就绪或异常时默认受限
      isFree = true
    }
    this.cachedIsFreeUser = { value: isFree, at: now }
    return isFree
  }

  private getCachedIgnoreRules(): ReturnType<typeof loadIgnoreRules> {
    const now = Date.now()
    if (this.cachedIgnoreRules && now - this.cachedIgnoreRules.at < 5_000) {
      return this.cachedIgnoreRules.value
    }
    const rules = loadIgnoreRules()
    this.cachedIgnoreRules = { value: rules, at: now }
    return rules
  }

  private initStatements(db: any) {
    // 关键修复：仅当连接未变化时才复用缓存语句。语言切换（数据库重建）后
    // databaseService.db 指向新的连接，必须重新 prepare，否则旧连接上的
    // prepared statement 会抛出 "The database connection is not open"
    if (this.currentDb === db) return
    this.currentDb = db
    this.selectWorkspaceFileStmt = db.prepare(`
      SELECT wf.id, wf.file_fingerprint, wf.is_analyzed, wf.modified_at, f.size
      FROM workspace_files wf
      LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      WHERE wf.workspace_id = ? AND wf.path = ?
    `)
    this.insertFileStmt = db.prepare(`
      INSERT INTO files (
        file_fingerprint, smart_name, size, extension, file_group,
        created_at, modified_at, accessed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_fingerprint) DO UPDATE SET
        size = excluded.size,
        extension = excluded.extension,
        smart_name = excluded.smart_name,
        file_group = excluded.file_group,
        modified_at = excluded.modified_at,
        accessed_at = ?
    `)
    this.insertWorkspaceFileStmt = db.prepare(`
      INSERT INTO workspace_files (
        file_fingerprint, workspace_id, directory_id, path, name,
        created_at, modified_at, accessed_at, is_analyzed, status,
        file_size, mtime_ms, is_ignored
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(workspace_id, path) DO UPDATE SET
        file_fingerprint = excluded.file_fingerprint,
        is_analyzed = excluded.is_analyzed,
        modified_at = excluded.modified_at,
        status = 1,
        accessed_at = ?
    `)
  }

  constructor(
    private getDependencies: () => {
      fileProcessor: FileProcessorService | undefined
      dimensionAnalyzer: DimensionAnalyzer | undefined
      errorRecoveryConfig: IErrorRecoveryConfig
    },
    private updateItemStatus: (
      itemId: number,
      status: any,
      progress: number,
      error?: string,
      extra?: any
    ) => void,
    private pause: () => void,
    private collectAnalysisStats: (
      timer: PerformanceTimer,
      effectiveAnalysisMode?: AnalysisMode
    ) => Promise<any>,
    private getModelName: (modelId: string, mode: string) => string,
    private analyzeDirectoryContext: (
      directoryPath: string,
      force?: boolean,
      cacheOnly?: boolean
    ) => Promise<any>
  ) {}

  /**
   * 获取数据库中已存在的基础信息
   */
  private getExistingBasicData(
    db: any,
    fingerprint: string,
    workspaceId: number,
    filePath: string
  ): {
    category?: any
    thumbnailPath?: string
    metadata?: any
    perception?: Record<string, any>
    content?: string
    ocr?: string
    lrc?: string
    asr?: string
  } {
    const result: {
      category?: any
      thumbnailPath?: string
      metadata?: any
      perception?: Record<string, any>
      content?: string
      ocr?: string
      lrc?: string
      asr?: string
    } = {}

    try {
      // 1. 获取 file_group (files 表)
      const fileRow = db
        .prepare('SELECT file_group FROM files WHERE file_fingerprint = ?')
        .get(fingerprint) as { file_group?: string } | undefined

      if (fileRow?.file_group) {
        try {
          result.category = JSON.parse(fileRow.file_group)
        } catch (e) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[复用数据] 解析 file_group JSON 失败: ${fingerprint}`
          )
        }
      }

      // 2. 获取 thumbnailPath (workspace_files 表)
      const wsFileRow = db
        .prepare(
          'SELECT thumbnail_path FROM workspace_files WHERE workspace_id = ? AND path = ? AND file_fingerprint = ?'
        )
        .get(workspaceId, filePath, fingerprint) as { thumbnail_path?: string } | undefined

      if (wsFileRow?.thumbnail_path) {
        result.thumbnailPath = wsFileRow.thumbnail_path
      }

      // 3. 获取 metadata (纯 exif), perception (file_contents.meta.perception), content, ocr, lrc, asr (file_contents 表)
      const contentRow = db
        .prepare(
          'SELECT exif, meta, content, ocr, lrc, asr FROM file_contents WHERE file_fingerprint = ?'
        )
        .get(fingerprint) as
        | {
            exif?: string
            meta?: string
            content?: string
            ocr?: string
            lrc?: string
            asr?: string
          }
        | undefined

      if (contentRow) {
        if (contentRow.exif) {
          try {
            // exif 列是 BLOB（compressText 压缩），需先解压再 JSON.parse；强制剥离任何历史残留的分析产物字段
            const exifText = decompressText(contentRow.exif as unknown as Buffer | string)
            result.metadata = sanitizePureFileExif(JSON.parse(exifText)) || {}
          } catch (e) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[复用数据] 解析 metadata JSON 失败: ${fingerprint}`
            )
          }
        }
        if (contentRow.meta) {
          const perception = readPerceptionFromContentMeta(contentRow.meta)
          if (Object.keys(perception).length > 0) {
            result.perception = perception
          }
        }
        if (contentRow.content) {
          // content 列是 BLOB（compressText 压缩），需解压还原为字符串
          result.content = decompressText(contentRow.content as unknown as Buffer | string)
        }
        if (contentRow.ocr) {
          result.ocr = decompressText(contentRow.ocr as unknown as Buffer | string)
        }
        if (contentRow.lrc) {
          result.lrc = decompressText(contentRow.lrc as unknown as Buffer | string)
        }
        if (contentRow.asr) {
          result.asr = decompressText(contentRow.asr as unknown as Buffer | string)
        }
      }
    } catch (error) {
      logger.error(LogCategory.ANALYSIS_QUEUE, `[复用数据] 查询数据库失败: ${fingerprint}`, error)
    }

    return result
  }

  /**
   * 复用基础数据时，过滤数据库中已存在的提取指标，只保留确实缺失的指标。
   * 用于让 Markitdown Server 实现按需提取，避免重复提取已有数据。
   *
   * 指标与基础数据的对应关系：
   * - document / text / ocr：内容（OCR 结果落库时已合并进 content 保存）
   * - metadata：元数据（file_contents.meta）
   * - magika：Magika 分类（files.file_group 或已恢复的 magikaCategory）
   * - thumbnail：缩略图（workspace_files.thumbnail_path）
   *
   * @param indicators 期望提取的指标列表
   * @param existingBasicData 数据库中已存在的基础数据
   * @param magikaCategory 已恢复的 Magika 分类（可能为 null）
   * @returns 需要请求 Markitdown Server 的缺失指标列表
   */
  /**
   * 统一获取用于 AI 推理的有效目录上下文（先确保父目录上下文就绪，再通过 getEffectiveDirectoryConfig
   * 合并多层级继承、工作区自定义配置与工作流预设规则，避免绕过多层级继承或忽略 workspace_config）
   */
  private async resolveEffectiveDirectoryContextForInference(parentDir: string): Promise<any> {
    const rawContext = await this.analyzeDirectoryContext(parentDir, false)
    try {
      const { directoryContextService } = await import('../../../main/state')
      const effectiveConfig = await directoryContextService?.getEffectiveDirectoryConfig(parentDir)
      if (effectiveConfig) {
        return effectiveConfig
      }
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[目录上下文] 解析有效继承配置失败，回退原始上下文: ${parentDir}`,
        err
      )
    }
    return rawContext
  }

  /**
   * 在标签仲裁（executeProTagReconciliation）落库后统一执行命名模板后处理渲染，
   * 保证实时分析（并行 GPU 分支与串行分支）与批量应用模板使用完全一致的标签源、作者源与 DSL 求值口径。
   */
  private async applyEffectiveNamingTemplatePostReconciliation(params: {
    db: any
    fileFingerprint: string
    filePath: string
    coreSmartName: string
    origExt: string
    stats: { size?: number; mtime?: Date; birthtime?: Date }
    processResult: any
    dimResult: any
    fallbackDirectoryContext?: any
  }): Promise<void> {
    const {
      db,
      fileFingerprint,
      filePath,
      coreSmartName,
      origExt,
      stats,
      processResult,
      dimResult,
      fallbackDirectoryContext
    } = params

    try {
      const parentDir = path.dirname(filePath)
      const { directoryContextService } = await import('../../../main/state')
      const effectiveDirConfig =
        (await directoryContextService?.getEffectiveDirectoryConfig(parentDir)) ||
        fallbackDirectoryContext
      const template = effectiveDirConfig?.namingTemplate?.trim()
      if (!template) return

      // 从数据库读取刚刚仲裁落库的完整标签集合（包含 CPU 事实标签如文件类型/设备型号 + AI 标签）
      const tagsRows = db
        .prepare(
          `
          SELECT
            ft.name,
            ftr.tag_code,
            COALESCE(NULLIF(ftr.via_parent_code, ''), ftr.tag_code) as dimension_code
          FROM file_tag_relations ftr
          LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
          WHERE ftr.file_fingerprint = ?
        `
        )
        .all(fileFingerprint) as Array<{
        name: string | null
        tag_code: string
        dimension_code: string
      }>

      const targetLocale =
        ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
      const isZh = targetLocale.toLowerCase().startsWith('zh')

      const dimensionTags: Record<string, string> = {
        ...(dimResult?.dimensionTags || (dimResult?.dimensions ? dimResult.dimensions : {}))
      }
      tagsRows.forEach(tr => {
        let name = tr.name || ''
        if (!name && tr.tag_code) {
          if (isZh) {
            name = getCanonicalConceptName(tr.tag_code) || ''
          }
          if (!name) {
            const map = databaseService.resolveTagDisplayNames([tr.tag_code], targetLocale)
            name = map[tr.tag_code] || ''
          }
          if (!name || name === tr.tag_code) {
            const parts = tr.tag_code.split('.')
            name = parts[parts.length - 1] || tr.tag_code
          }
        }
        if (tr.dimension_code && name) {
          dimensionTags[tr.dimension_code] = name
        }
      })

      const fileRenameContext = {
        id: 0,
        path: filePath,
        name: path.basename(filePath),
        smartName: coreSmartName,
        rawSmartName: coreSmartName,
        size: stats?.size,
        extension: path.extname(filePath).replace(/^\./, ''),
        modifiedAt: stats?.mtime,
        createdAt: stats?.birthtime,
        qualityScore: processResult?.qualityScore,
        tags:
          tagsRows.length > 0
            ? tagsRows.map(tr => ({ dimensionName: tr.dimension_code, tagValue: tr.name }))
            : dimResult?.tags || [],
        dimensionTags,
        metadata: processResult?.metadata,
        author: processResult?.author || processResult?.metadata?.author,
        language: processResult?.language || processResult?.metadata?.language
      }

      const rendered = NamingDSLEngine.renderTemplate(template, fileRenameContext, 1, true)
      if (rendered && rendered.trim()) {
        const dotExt = origExt.startsWith('.') ? origExt : origExt ? `.${origExt}` : ''
        let finalTemplatedName = rendered.trim()
        if (dotExt && !finalTemplatedName.toLowerCase().endsWith(dotExt.toLowerCase())) {
          finalTemplatedName = `${finalTemplatedName}${dotExt}`
        }
        db.prepare(
          'UPDATE files SET smart_name = ?, smart_name_template_source = ?, modified_at = CURRENT_TIMESTAMP WHERE file_fingerprint = ?'
        ).run(finalTemplatedName, 'template', fileFingerprint)
      }
    } catch (templateErr) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[智能命名模板] 仲裁后渲染命名模板失败: ${filePath}`,
        templateErr
      )
    }
  }

  private filterMissingIndicators(
    indicators: string[],
    existingBasicData: {
      category?: any
      thumbnailPath?: string
      metadata?: any
      content?: string
    },
    magikaCategory: MagikaCategory | null
  ): string[] {
    return indicators.filter(indicator => {
      switch (indicator) {
        case 'document':
        case 'text':
        case 'ocr':
          // 内容已存在（OCR 结果在落库时已合并进 content）
          return !existingBasicData.content
        case 'metadata':
          return !existingBasicData.metadata
        case 'magika':
          return !magikaCategory && !existingBasicData.category
        case 'thumbnail':
          return !existingBasicData.thumbnailPath
        default:
          return true
      }
    })
  }

  /**
   * 处理文件项（按 phase 函数重载：'cpu' 精确返回 CpuPhaseOutcome，'gpu' | 'all' 返回 void）
   */
  async processFile(
    item: AnalysisQueueItem,
    signal: AbortSignal | undefined,
    phase: 'cpu',
    cpuSkipped?: boolean
  ): Promise<CpuPhaseOutcome>
  async processFile(
    item: AnalysisQueueItem,
    signal?: AbortSignal,
    phase?: 'gpu' | 'all',
    cpuSkipped?: boolean
  ): Promise<void>
  async processFile(
    item: AnalysisQueueItem,
    signal?: AbortSignal,
    phase: 'cpu' | 'gpu' | 'all' = 'all',
    cpuSkipped = false
  ): Promise<CpuPhaseOutcome | void> {
    const deps = this.getDependencies()
    // slice-3 双层仲裁：Tier 1（Omni/预置数据）产出的可读命名，作为 Tier 2 AI 推理失败的静默保底
    let tier1FallbackName: string | null = null
    let filePath: string | null = null
    let currentWorkspaceId: number | null | undefined = null
    let analysisMode = getEffectiveAnalysisMode()
    let fileAsrLease: { release(): void } | null = null
    try {
      // 入口中止检查：用户点击暂停时，队列服务的 pause() 会 abort 当前 signal。
      // 必须在真正开始分析前检查一次，否则已排队的下一个文件仍会照常执行，
      // 导致「点了暂停但文件还在一个接一个地分析」。
      this.throwIfAborted(signal)

      try {
        moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
        moduleHibernationCoordinator.cancelIdleHibernation('analysis_suite')
      } catch (hibErr) {
        logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 通知休眠协调器置位失败:', hibErr)
      }

      // V2.2 架构：优先从 item.path 获取，如果存在则通过 item_id 查询数据库
      filePath = (item as any).file_path || item.path
      const itemId = (item as any).item_id
      const itemType = (item as any).item_type || 'file'

      // 如果没有 filePath 但有 item_id，根据类型从对应表查询真实路径
      if (!filePath && itemId) {
        const db = databaseService.db
        if (db) {
          let wf: any = null
          if (itemType === 'directory') {
            wf = db
              .prepare(`SELECT path FROM workspace_directories WHERE id = ?`)
              .get(itemId) as any
          } else {
            wf = db.prepare(`SELECT path FROM workspace_files WHERE id = ?`).get(itemId) as any
          }
          if (wf && wf.path) {
            filePath = wf.path
          }
        }
      }

      // 如果仍然没有 filePath，报错
      if (!filePath) {
        logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 无法获取文件路径: ${item.id}`)
        this.updateItemStatus(item.id, 'failed', 0, '文件路径丢失')
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }

      // 1. 获取工作空间归属：优先使用 item 携带的 ID，否则进行路径搜索
      currentWorkspaceId = item.workspaceId
      if (!currentWorkspaceId) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 队列项未携带 workspaceId，尝试通过路径回捞: ${filePath}`
        )
        const rootDir = await databaseService.findRootWorkspaceDirectory(filePath)
        currentWorkspaceId = rootDir?.id
      }

      if (!currentWorkspaceId) {
        logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 无法确定文件所属工作空间: ${filePath}`)
        this.updateItemStatus(item.id, 'failed', 0, '工作空间归属不明')
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }

      // [OBS-02] 单文件快照锁定：消费 WorkspaceDao.getById 已刷新的配置（由 resolveWorkspaceEffectiveConfig
      // 经 databaseService.getWorkspaceConfig 读取），全程贯穿 Stage 1~4 与长视频 0~k 切片，杜绝途中漂移串扰。
      const workspaceCtx = await lockWorkspaceAnalysisContext(
        currentWorkspaceId,
        getHasInstalledAiEngine()
      )
      const effectiveParams = workspaceCtx.effectiveConfig.effectiveParams
      const capabilities = workspaceCtx.effectiveConfig.capabilities
      analysisMode = effectiveParams.analysisMode

      // ========== 测试模式拦截器 ==========
      // 检查特定的 Mock JSON 文件是否存在作为测试环境的唯一标识
      const mockJsonPath = process.env.TEST_MOCK_JSON_PATH
      if (mockJsonPath && fs.existsSync(mockJsonPath)) {
        const handled = await this.applyMockResult(item.id, filePath, currentWorkspaceId)
        if (handled) {
          logger.debug(LogCategory.ANALYSIS_QUEUE, `[测试模式] 拦截器已处理完成: ${item.name}`)
          return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
        }
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[测试模式] 拦截器未能从模拟库找到结果: ${item.name}`
        )
        // 普通集成测试模式下未命中 mock 也直接标记为完成，避免因缺少真实 AI 服务导致队列卡死；E2E 测试模式正常走真实 AI
        const isTest = shouldSkipAIServiceInTest()
        if (isTest) {
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[测试模式] 文件不在 mock 库中，标记为已跳过: ${item.name}`
          )
          this.updateItemStatus(item.id, 'completed', 100)
          return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
        }
      }

      const timer = new PerformanceTimer(filePath)
      const db = databaseService.db
      if (!db) {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 数据库连接不可用')
        this.updateItemStatus(item.id, 'failed', 0, '数据库未初始化')
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }
      this.initStatements(db)

      const reuseBasicAnalysisData = effectiveParams.reuseBasicAnalysisData
      const initialStage = db ? getFileStageFromDB(db, currentWorkspaceId, filePath) : 0

      // [OBS-02] analysisMode 已在入口由锁定快照赋值，严禁再次从全局 ConfigOrchestrator 覆写

      if (phase === 'all' || phase === 'cpu') {
        // 串行拆分（phase === 'cpu'）与整流程（phase === 'all'）均复核 Stage >= 2 基础数据完整性，
        // 避免已提取完基础数据的文件重复执行 CPU 提取
        let alreadyAnalyzed = false
        let existingFp: string | undefined
        try {
          const wfRow = db
            .prepare(
              `SELECT is_analyzed, file_fingerprint FROM workspace_files WHERE workspace_id = ? AND path = ?`
            )
            .get(currentWorkspaceId, filePath) as
            | { is_analyzed?: number; file_fingerprint?: string }
            | undefined
          alreadyAnalyzed = wfRow?.is_analyzed === 1
          existingFp = wfRow?.file_fingerprint
        } catch {
          // 忽略查询异常，视为未完成过分析
        }

        let forcedReextract = false
        if (item.forceReanalyze === true || alreadyAnalyzed) {
          // 重新分析（用户主动触发或已分析文件再次入队）：必须进入 Stage 2 执行标签提取，
          // 严禁整体跳过 Stage 2；reuseBasicAnalysisData 仅控制 Stage 2 内部跳过文件内容萃取。
          forcedReextract = true
        } else if (!reuseBasicAnalysisData) {
          // 未完成分析的续跑场景（非 forceReanalyze 且 !alreadyAnalyzed）沿用 Stage 2 成果
          forcedReextract = false
        } else {
          // 用户配置开启复用：严格检查核心数据（向量、OCR、LRC、内容摘要、切片等）是否齐全
          const completeness = await checkBasicDataCompleteness(
            db,
            currentWorkspaceId,
            filePath,
            workspaceCtx.effectiveConfig,
            existingFp
          )
          if (!completeness.isComplete) {
            // 数据有残缺（如向量未落盘、缺少 OCR 等），即使用户开启复用，也必须进入 CPU 提取补全
            forcedReextract = true
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[串行队列] 文件基础数据不完整 (${completeness.missingReasons.join(', ')})，触发 CPU 阶段重新提取: ${item.name}`
            )
          } else {
            // 数据健全存在（向量在、切片在、OCR在、摘要在）：复用并跳过 CPU 提取
            forcedReextract = false
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[串行队列] 文件基础数据健全存在（向量、OCR/LRC/摘要均完备），执行复用并跳过 CPU 提取: ${item.name}`
            )
          }
        }

        if (initialStage >= 2 && !forcedReextract) {
          if (isAiStageEnabled(analysisMode)) {
            // quick_name / full 模式：跳过 CPU 提取，直接进入 GPU AI 阶段（stage3/4）。
            // 注意：AI 阶段入口会自行校验并撤销「以当前模式衡量尚未达标」的残留 is_analyzed 标记。
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[串行队列] 文件已处于 Stage ${initialStage} >= 2，跳过 CPU 提取，直接进入 GPU AI 阶段: ${item.name}`
            )
            if (phase === 'cpu') {
              return { outcome: 'proceed', fingerprint: existingFp ?? '', cpuSkipped: true }
            }
            return this.processFile(item, signal, 'gpu', true)
          }
          // 简单模式（simple）不执行 AI 阶段，其完成标志即 stage 2（CPU 内容提取完成）。
          // 此时 stage 已 >= 2 必然满足完成条件，因此可直接补写完成标记并结束，
          // 无需再重复跑一遍 CPU 提取。此前的实现在 alreadyAnalyzed 为 true 时会继续重跑 CPU，
          // 既浪费算力，也无法修正「stage 达标但 is_analyzed 错误为 0」的状态。
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[串行队列] 文件已处于 Stage ${initialStage}，简单模式（${analysisMode}）下已满足完成条件，确保完成标记后就绪: ${item.name}`
          )
          if (!alreadyAnalyzed) {
            await databaseService.markFileAnalyzed(currentWorkspaceId, filePath)
          }
          this.updateItemStatus(item.id, 'completed', 100)
          return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'simple' } : undefined
        }
      }

      let currentStats: fs.Stats | null = null
      try {
        currentStats = fs.statSync(filePath)
      } catch (e) {
        logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 无法读取文件状态: ${filePath}`, e)
        this.updateItemStatus(item.id, 'failed', 0, '文件不可读或已移除')
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }

      const rootWorkspaceDir = await databaseService.getWorkspaceDirectoryById(currentWorkspaceId)
      if (!rootWorkspaceDir) {
        throw new Error(`工作区目录未找到: id=${currentWorkspaceId}`)
      }
      const isPrivate = rootWorkspaceDir.type === 'PRIVATE'
      const isSpeedy = rootWorkspaceDir?.type === 'SPEEDY'

      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[配额调试] 文件: ${filePath}, workspaceId: ${currentWorkspaceId}, 目录类型: ${rootWorkspaceDir?.type || 'unknown'}, isPrivate: ${isPrivate}`
      )

      if (isPrivate) {
        try {
          const result = await quotaChecker.check('analyze_file', 1)
          if (!result.allowed) {
            throw new Error(
              t(
                '配额已用尽：已分析 {count} 个私有目录文件，当前配额为 {quota} 个文件。可以通过邀请好友解锁更多额度。',
                { count: result.current, quota: result.limit }
              )
            )
          }
        } catch (error: any) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[配额限制] 文件无法分析：${filePath}`,
            error.message
          )
          this.updateItemStatus(item.id, 'failed', 0, error.message)
          this.pause() // 配额超限，立即暂停队列
          return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
        }
      }

      const actualSize = currentStats.size
      if (actualSize === 0) {
        const fileName = item.name || path.basename(filePath) || '未知文件'
        logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 发现空文件，跳过AI分析: ${fileName}`)
        await this.handleEmptyFile(item, currentWorkspaceId)
        this.updateItemStatus(item.id, 'completed', 100)
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'empty' } : undefined
      }

      const language =
        ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'

      if (phase === 'gpu') {
        // 进入 AI 阶段前检查中止：AI 推理耗时较长，若用户已点击暂停则不应再启动
        this.throwIfAborted(signal)

        // simple 模式不执行 AI 阶段（stage3/4），
        // 该防御覆盖并行流水线运行中切换分析模式后 GPU 消费者继续处理文件的情况。
        //
        // 重要：仅跳过 AI 阶段是不够的。若文件在切换前（如 quick_name）已完成 CPU 内容提取
        // （analysis_stage >= 2，即 simple 模式的完成标志），则在新模式（simple）下已满足完成条件，
        // 必须在此处补写 workspace_files.is_analyzed = 1 并刷新 last_analyzed_at。
        // 否则会出现「分析队列显示 completed，但 is_analyzed 仍为 0」的状态错位，
        // 导致已分析页面统计与真实目录不一致，且该文件永远不会被再次标记。
        if (!isAiStageEnabled(analysisMode)) {
          const currentStage = getFileStageFromDB(db, currentWorkspaceId, filePath)
          // 简单分类模式的完成标志是 stage 2（CPU 内容提取完成）
          const canMark = isAnalysisComplete(currentStage, analysisMode)
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 非 AI 模式（${analysisMode}）跳过 GPU AI 阶段: ${item.name}`,
            { currentStage, willMarkAnalyzed: canMark }
          )
          if (canMark) {
            await databaseService.markFileAnalyzed(currentWorkspaceId, filePath)
          }
          this.updateItemStatus(item.id, 'completed', 100)
          return
        }

        // 即将执行 AI 阶段，先保证 is_analyzed 与「当前模式 + 实际 stage」自洽。
        //
        // 背景：is_analyzed 是单向标记（只在达标时置 1，从不回退），但其判定标准取决于
        // 当时的 ANALYSIS_MODE。当分析过程中把模式切换到要求更高的模式时
        // （例如 simple -> quick_name，或 full -> ...），低模式阶段写入的 is_analyzed=1
        // 会残留下来：若后续 AI 阶段失败/中断，该文件会被长期误判为「已完成」，
        // 表现为已分析页面统计到它、但它既无智能命名也无标签。
        //
        // 因此进入 AI 阶段前必须撤销「以当前模式衡量尚未达标」的旧标记，
        // 让本次 AI 阶段在真正达成后重新落库 is_analyzed=1。
        try {
          const stageBeforeGpu = getFileStageFromDB(db, currentWorkspaceId, filePath)
          if (!isStageSufficientForMode(stageBeforeGpu, analysisMode)) {
            const reverted = db
              .prepare(
                `UPDATE workspace_files SET is_analyzed = 0
                 WHERE workspace_id = ? AND path = ? AND is_analyzed = 1`
              )
              .run(currentWorkspaceId, filePath)
            if (reverted.changes > 0) {
              logger.debug(
                LogCategory.ANALYSIS_QUEUE,
                `[分析队列] 模式（${analysisMode}）下 stage=${stageBeforeGpu} 未达标，撤销残留的已分析标记，交由 AI 阶段重新判定: ${item.name}`
              )
            }
          }
        } catch (revertError) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 校验并撤销残留的已分析标记失败: ${item.name}`,
            revertError
          )
        }

        const existingWorkspaceFile = this.selectWorkspaceFileStmt.get(
          currentWorkspaceId,
          filePath
        ) as any
        let fileFingerprint = existingWorkspaceFile?.file_fingerprint
        if (!fileFingerprint) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] GPU 阶段发现文件尚未记录指纹 (${filePath})，正在自动计算并补建基础记录...`
          )
          try {
            fileFingerprint = await calculateFileFingerprint(filePath)
            const stats = currentStats || fs.statSync(filePath)
            const { fileType: initialFileType, smartName: initialSmartName } =
              this.getEnhancedFileInfo(path.basename(filePath), item.type, filePath, null)
            // 确保 files 与 workspace_files 正确关联
            db.prepare(
              `INSERT INTO files (file_fingerprint, smart_name, size, extension, created_at, modified_at, accessed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(file_fingerprint) DO UPDATE SET
                 smart_name = COALESCE(files.smart_name, excluded.smart_name)`
            ).run(
              fileFingerprint,
              initialSmartName,
              stats.size,
              normalizeFileExtension(initialFileType),
              new Date(stats.birthtime).toISOString(),
              new Date(stats.mtime).toISOString(),
              new Date(stats.atime).toISOString()
            )

            db.prepare(
              `INSERT INTO workspace_files (workspace_id, directory_id, path, name, file_fingerprint, is_analyzed, created_at, modified_at, accessed_at, file_size, mtime_ms, is_ignored)
               VALUES (?, (SELECT id FROM workspace_directories WHERE workspace_id = ? AND path = ?), ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(workspace_id, path) DO UPDATE SET
                 file_fingerprint = excluded.file_fingerprint,
                 modified_at = excluded.modified_at,
                 accessed_at = excluded.accessed_at,
                 file_size = CASE WHEN excluded.file_size = 0 THEN workspace_files.file_size ELSE excluded.file_size END,
                 mtime_ms = CASE WHEN excluded.mtime_ms = 0 THEN workspace_files.mtime_ms ELSE excluded.mtime_ms END`
            ).run(
              currentWorkspaceId,
              currentWorkspaceId,
              path.dirname(filePath),
              filePath,
              path.basename(filePath),
              fileFingerprint,
              new Date().toISOString(),
              new Date().toISOString(),
              new Date().toISOString(),
              stats?.size ?? 0,
              Math.trunc(stats?.mtimeMs ?? Date.now()),
              shouldIgnoreFile(filePath, path.basename(filePath), this.getCachedIgnoreRules())
                ? 1
                : 0
            )
          } catch (fpErr: any) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] GPU 阶段自动计算指纹失败，平滑回退至 CPU 阶段提取: ${fpErr.message}`
            )
            await this.processFile(item, signal, 'cpu', true)
            return
          }
        }

        // ⚠️ 严禁在此处（AI / GPU 阶段）清空 file_tag_relations。
        //
        // 前科（面板无标签事故）：并行流水线的 CPU 与 GPU 是两次独立 processFile 调用且共享同一
        // item，forceReanalyze 在 GPU 阶段仍为 true。原先此处按 forceReanalyze 清空，会把 CPU 阶段
        // 刚落库的新标签全部删除；随后 AI 阶段失败并被 Tier 1 静默降级（不再重新落库），标签永久
        // 丢失 —— 日志里 43 条标签「入库完成」、file_tags_private 节点也在，但 file_tag_relations
        // 全表为空，属性面板因无标签而不渲染。
        //
        // 正确的清空时机是 CPU 阶段的 Stage 2 落库点之前（见下方「Stage 2 标签即时落库」段落），
        // 那里「先清旧、再落新」，且同一轮分析内只执行一次。

        const existingBasicData = this.getExistingBasicData(
          db,
          fileFingerprint,
          currentWorkspaceId,
          filePath
        )
        const enhancedInfo = this.getEnhancedFileInfo(
          item.name,
          item.type,
          filePath,
          existingBasicData.category || null
        )

        let baseMetadata = existingBasicData.metadata || {}
        // 健壮性保障：如果数据库现有 metadata 为空或缺乏 Exif 详细属性（如历史只存了 raw_smart_name 等），通过 Omni 补捞
        const hasExifDetail = Boolean(
          baseMetadata.Make ||
          baseMetadata.Model ||
          baseMetadata.ImageWidth ||
          baseMetadata.ImageSize ||
          baseMetadata.Megapixels ||
          baseMetadata.MIMEType ||
          baseMetadata.camera ||
          baseMetadata.exif ||
          baseMetadata.exiftool ||
          baseMetadata.image ||
          baseMetadata.imageSize ||
          baseMetadata.ExposureTime ||
          baseMetadata.FNumber ||
          baseMetadata.duration ||
          baseMetadata.audio ||
          baseMetadata.video
        )
        if (!hasExifDetail) {
          try {
            const extractedMeta = await omniService.extractMetadataFull(filePath)
            if (extractedMeta && Object.keys(extractedMeta).length > 0) {
              baseMetadata = {
                ...extractedMeta,
                ...baseMetadata
              }
            }
          } catch (e) {
            logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] GPU阶段补捞 Omni 元数据失败:', e)
          }
        }

        const effectiveMimeType =
          existingBasicData.category?.mime_type || getMimeType(enhancedInfo.fileType)

        // 回捞 Stage 2 存量标签（解除 !forceReanalyze 屏蔽）：
        // 1. 全量标签用于计算 fallbackRating（严防缺失指标冲掉 R-18）；
        // 2. 仅将 tag_group IN ('fact', 'fused', 'visual') 注入 groundTruthTags（绝不注入 'user' / 'ai'）。
        let existingTagRows: Array<any> = []
        if (fileFingerprint) {
          try {
            existingTagRows = db
              .prepare(
                `
                SELECT r.tag_code, r.via_parent_code, r.tag_group, r.confidence,
                       tp.code_path, tp.depth, t.name as tag_name
                FROM file_tag_relations r
                JOIN tag_paths tp ON tp.path_id = r.path_id
                LEFT JOIN file_tags_private t ON r.tag_code = t.code
                WHERE r.file_fingerprint = ?
              `
              )
              .all(fileFingerprint) as Array<any>
          } catch (fetchErr) {
            logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 回捞已存在标签失败:', fetchErr)
          }
        }

        // 双重保底：优先从 file_contents.meta.perception 恢复 omniPerception（严禁再从 exif 读写分析结果）；
        // 若缺失，从 Stage 2 已持久化的标签中反查内容分级（严禁缺失指标或未完备时回退生成全年龄冲掉 R-18）
        const persistedPerception = existingBasicData.perception || {}
        const isBaseIncomplete =
          persistedPerception.nsfw_completeness === 'partial' ||
          persistedPerception.nsfw_completeness === 'disabled'
        let fallbackRating: string | undefined
        if (!persistedPerception.content_rating && Array.isArray(existingTagRows)) {
          const existingCodes = new Set(existingTagRows.map(r => r.tag_code))
          if (existingCodes.has(CONTROLLED_CONCEPTS['R-18G'])) fallbackRating = 'R-18G'
          else if (existingCodes.has(CONTROLLED_CONCEPTS['R-18'])) fallbackRating = 'R-18'
          else if (existingCodes.has(CONTROLLED_CONCEPTS['R-15'])) fallbackRating = 'R-15'
          else if (existingCodes.has(CONTROLLED_CONCEPTS['PG-13'])) fallbackRating = 'PG-13'
          else if (!isBaseIncomplete && existingCodes.has(CONTROLLED_CONCEPTS['全年龄'])) {
            fallbackRating = '全年龄'
          }
        }

        // 全量恢复 Stage 2 持久化到 file_contents.meta.perception 的所有感知信号，
        // 避免逐字段手工枚举导致 mosaic_*/watermark_*/audio_events/clip_high_confidence_tags 等下游字段断链
        const restoredOmniPerception: Record<string, any> = {
          ...persistedPerception,
          content_rating: persistedPerception.content_rating || fallbackRating,
          author: persistedPerception.author ?? baseMetadata?.author
        }

        const preflightContext = await executeProPreflightAsync(
          {
            filePath,
            fileName: item.name,
            fileSize: currentStats.size,
            fileCategory: enhancedInfo.fileType,
            mimeType: effectiveMimeType,
            contentPreview: existingBasicData.content
              ? existingBasicData.content.slice(0, 1000)
              : undefined,
            metadata: baseMetadata,
            omniPerception: restoredOmniPerception,
            stats: currentStats,
            // perception_nsfw 未启用时，预检必须整段跳过敏感内容判定（含 AC 字典树文本兜底）
            nsfwPerceptionEnabled: capabilities.nsfwEffectivelyEnabled
          },
          { signal }
        )

        if (Array.isArray(existingTagRows) && existingTagRows.length > 0) {
          const currentTags = preflightContext.groundTruthTags || []
          for (const row of existingTagRows) {
            if (
              row.tag_group !== 'fact' &&
              row.tag_group !== 'fused' &&
              row.tag_group !== 'visual'
            ) {
              continue
            }
            let tagName = row.tag_name
            if (!tagName && row.tag_code) {
              tagName = getCanonicalConceptName(row.tag_code) || ''
              if (!tagName) {
                const displayMap = databaseService.resolveTagDisplayNames([row.tag_code])
                tagName = displayMap[row.tag_code] || ''
              }
              if (!tagName) {
                const parts = row.tag_code.split('.')
                tagName = parts[parts.length - 1] || row.tag_code
              }
            }
            if (
              tagName &&
              !currentTags.some(t => t.code === row.tag_code || t.tagName === tagName)
            ) {
              currentTags.push({
                tagName,
                confidence: typeof row.confidence === 'number' ? row.confidence : 0.85,
                tagCode: row.tag_code,
                code: row.tag_code,
                viaParentCode: row.via_parent_code,
                parentCodes: row.via_parent_code ? [row.via_parent_code] : undefined,
                codePath: row.code_path,
                // 模型 B 已无 name_path 物化列：展示名置空交下游按 code_path 拆段实时译名
                namePath: '',
                depth: typeof row.depth === 'number' ? row.depth : undefined,
                group: row.tag_group || 'fused'
              })
            }
          }
          preflightContext.groundTruthTags = currentTags
        }

        baseMetadata = preflightContext.flattenedMetadata
        if (preflightContext.flattenedMetadata?.smart_name) {
          enhancedInfo.smartName = preflightContext.flattenedMetadata.smart_name
        }

        // slice-3 双层仲裁：GPU 阶段正式开始 AI 推理前，记录 Tier 1 已确认的命名作为保底
        tier1FallbackName = enhancedInfo.smartName || item.name || null

        const fileInfo: FileInfoInput = {
          path: filePath,
          name: enhancedInfo.smartName,
          type: enhancedInfo.fileType,
          size: currentStats.size,
          content: existingBasicData.content || '',
          metadata: baseMetadata
        }

        let thumbnailRelativePath = existingBasicData.thumbnailPath || undefined
        if (!thumbnailRelativePath && fileFingerprint) {
          try {
            const existingThumb = await thumbnailService.hasThumbnail(
              rootWorkspaceDir?.path,
              fileFingerprint
            )
            if (existingThumb.exists) {
              thumbnailRelativePath = existingThumb.absolutePath
            }
          } catch {}
        }

        // 现在运行 GPU 本地 AI：快速命名直接执行 Stage 4(维度与智能命名)；全面分析从 Stage 3(质量打分)开始
        const initialGpuStage = analysisMode === 'quick_name' ? 4 : 3
        const initialGpuProgress = analysisMode === 'quick_name' ? 25 : 15
        this.updateItemStatus(item.id, 'analyzing', initialGpuProgress, undefined, {
          analysisStage: initialGpuStage
        })

        let directoryContext: any = null
        // 目录上下文在并行流水线中的唯一获取位置：此时 CPU 阶段（stage1/stage2）已结束，
        // 本处位于 AI 阶段（stage3/4）推理之前，符合「CPU 阶段不依赖目录语义」的架构约定。
        try {
          const parentDir = path.dirname(filePath)
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[目录上下文] 文件 ${item.name} 开始 AI 分析，优先获取/解析所在父级目录有效配置: ${parentDir}`
          )
          directoryContext = await this.resolveEffectiveDirectoryContextForInference(parentDir)
        } catch (dirCtxError) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[目录上下文] GPU阶段预获取父级目录上下文失败: ${filePath}`,
            dirCtxError
          )
        }

        if (!deps.dimensionAnalyzer) {
          // 显式上报缺失依赖，避免只留一句无上下文的「AI 服务未就绪」
          // （典型成因：适配器装配失败导致 dimensionAnalyzer 从未被构造）
          logger.error(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] dimensionAnalyzer 缺失，无法进入 AI 阶段: ${item.name}` +
              `（fileProcessor=${deps.fileProcessor ? 'ok' : 'missing'}）`
          )
          throw new Error('AI 服务未就绪')
        }

        let processResult: any
        let dimResult: any
        // CPU 阶段已用时长（并行流水线下由上一次 processFile 登记）；读后即删，避免长期驻留
        const elapsedBeforeAiMs = cpuPhaseElapsedMs.get(item.id) ?? 0
        cpuPhaseElapsedMs.delete(item.id)

        if (analysisMode === 'quick_name') {
          const quickRes = await processQuickNameAnalysis(
            item,
            fileFingerprint,
            fileInfo,
            thumbnailRelativePath,
            rootWorkspaceDir.path,
            timer,
            deps,
            {
              language,
              directoryContext,
              magikaCategory: existingBasicData.category || null,
              isSpeedy,
              initialStage,
              forceReanalyze: item.forceReanalyze === true
            },
            this.updateItemStatus.bind(this)
          ).catch(err => {
            // Fix-07：推理阶段边界打 errorPhase 标记，外层 catch 依结构化分类判定降级
            throw tagErrorPhase(err, 'inference')
          })
          processResult = quickRes.processResult
          dimResult = quickRes.dimResult
        } else {
          const fullRes = await processLocalAnalysis(
            item,
            fileFingerprint,
            fileInfo,
            thumbnailRelativePath,
            rootWorkspaceDir.path,
            timer,
            deps,
            {
              language,
              directoryContext,
              magikaCategory: existingBasicData.category || null,
              isSpeedy,
              initialStage,
              forceReanalyze: item.forceReanalyze === true,
              // 并行流水线：本次 timer 从 GPU 阶段起算，需补上 CPU 阶段（含视频向量 + ASR）耗时
              elapsedBeforeAiMs,
              // [SLICE-04] 透传工作区锁定的视频参数，AI 阶段超时预算与 CPU 阶段同源
              videoParams: {
                videoFrameQuotaMax: effectiveParams.videoFrameQuotaMax,
                videoSoftTokenBudget: effectiveParams.videoSoftTokenBudget,
                videoAsrDurationSec: effectiveParams.videoAsrDurationSec
              }
            },
            this.updateItemStatus.bind(this)
          ).catch(err => {
            // Fix-07：推理阶段边界打 errorPhase 标记，外层 catch 依结构化分类判定降级
            throw tagErrorPhase(err, 'inference')
          })
          processResult = fullRes.processResult
          dimResult = fullRes.dimResult
        }

        // GPU 复用分支：CPU 阶段已把 Omni 5W 造句 / 多模态融合轨的 content_description 写入
        // files.description。此处按「AI 有依据则覆盖，AI 无依据（如非多模态模型看图片）则让位
        // 视觉描述」的单一事实源解析最终描述（见 resolve-file-description.ts）。
        // 判定不在此处内联，避免与主流程分支漂移（历史上正因漏做回填，AI 描述被 COALESCE 吞掉）。
        // 本分支不传 omniDescription：返回 null 时由 file-dao 的 COALESCE(?, description)
        // 保留 CPU 阶段已落库的 Omni 描述。
        processResult.description =
          resolveFileDescription({
            aiDescription: dimResult?.description,
            aiLacksVisualGrounding: dimResult?.lacksVisualGrounding
          }) ?? undefined

        this.updateItemStatus(item.id, 'analyzing', 98)

        // AI 智能名占位符模板回吐防护（缺陷实证 2026-10-20：.lnk 文件被端侧模型
        // 按提示词「【形态】主体」模板逐字命名为"[形态]主体(n)"）。
        // 本地 AI 链路历史未过 cleanSmartName 失败检测（云端 save-cloud-result 一直有），
        // 此处统一补齐：命中失败特征（[领域]/【形态】/主体(n) 等）即视为 AI 未产出
        // 可用核心名，回落机器命名或原文件名，coreNameSource 同步降级保证口径真实。
        const originalStemName = path.basename(filePath, path.extname(filePath))
        const aiSmartNameCleaned = dimResult?.smartName
          ? cleanSmartName(dimResult.smartName, path.basename(filePath))
              .replace(/\.[a-zA-Z0-9]{1,10}$/i, '')
              .trim()
          : ''
        // cleanSmartName 命中失败特征时回退为原文件名；与原名一致即视为无可用 AI 核心名
        const hasUsableAiSmartName =
          Boolean(aiSmartNameCleaned) && aiSmartNameCleaned !== originalStemName
        const hasSubstantive = hasSubstantiveContent(fileInfo.content)
        const isCopied = isSmartNameCopied(aiSmartNameCleaned, originalStemName)
        const hasValid5W =
          Boolean(enhancedInfo.smartName) && enhancedInfo.smartName !== originalStemName

        let rawCoreSmartName = ''
        let coreNameSource: SmartNameSource | null = null

        if (!isCopied && hasUsableAiSmartName) {
          // 优选：大模型完成实质地道提炼
          rawCoreSmartName = aiSmartNameCleaned
          coreNameSource = 'ai'
        } else if (hasSubstantive && hasValid5W) {
          // 次优：有正文但大模型偷懒照抄，拦截回落 CPU 5W 机械名
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            '[智能命名仲裁] 检测到大模型偷懒照抄原名，回落采纳 CPU 5W 机械名',
            {
              aiSmartNameCleaned,
              originalStemName,
              fallback5W: enhancedInfo.smartName
            }
          )
          rawCoreSmartName = enhancedInfo.smartName
          coreNameSource = 'machine'
        } else if (aiSmartNameCleaned) {
          // 兜底 1: 正文不足但 AI 给出了规范化包装（若照抄原名则来源为 null）
          rawCoreSmartName = aiSmartNameCleaned
          coreNameSource = isCopied ? null : 'ai'
        } else if (hasValid5W) {
          // 兜底 2: 无可用 AI 产出，回落 CPU 5W 机械名
          rawCoreSmartName = enhancedInfo.smartName
          coreNameSource = 'machine'
        } else {
          // 兜底 3: 全无，保留原文件名
          rawCoreSmartName = originalStemName
          coreNameSource = null
        }
        const origExt = path.extname(filePath).replace(/^\./, '')
        // rawSmartName 不需要带扩展名
        let coreSmartName = rawCoreSmartName
        if (coreSmartName) {
          if (origExt) {
            coreSmartName = coreSmartName.replace(new RegExp(`\\.${origExt}$`, 'i'), '')
          }
          coreSmartName = coreSmartName.replace(/\.[a-zA-Z0-9]{1,10}$/i, '').trim()
        }
        if (!coreSmartName) {
          coreSmartName = path.basename(filePath, path.extname(filePath))
        }
        if (!processResult.author && baseMetadata?.author) {
          processResult.author = baseMetadata.author
        }
        let finalSmartName = coreSmartName

        // 持久化 raw_smart_name（保留原始未经模板包裹、无扩展名的 AI 核心名称）——落 files.raw_smart_name 列
        ;(processResult as any).rawSmartName = coreSmartName

        // 核心规范：smart_name 字段总是要保存扩展名后缀，raw_smart_name 才不包含扩展名
        // 注：namingTemplate 后处理渲染统一延后至 executeProTagReconciliation 标签仲裁落库之后执行，
        // 确保 CPU 事实标签（文件类型/设备型号等）与 AI 标签均已就绪。
        const dotExt = origExt.startsWith('.') ? origExt : origExt ? `.${origExt}` : ''
        if (dotExt && !finalSmartName.toLowerCase().endsWith(dotExt.toLowerCase())) {
          finalSmartName = `${finalSmartName}${dotExt}`
        }

        // 本次 AI 阶段实际达成的阶段：quick_name 完成维度与智能命名（stage 3），full 额外完成质量评分（stage 4）。
        // 取与已有阶段（initialStage）的较大值，避免「曾以更高模式分析过、之后切到较低模式重跑」时把阶段回退。
        const gpuCompletionStage = resolveAchievedStage(
          getAiTargetStage(analysisMode),
          initialStage
        )
        ;(processResult as any).effectiveAnalysisMode = analysisMode
        ;(processResult as any).appliedCapabilities = {
          analysisStage: gpuCompletionStage
        }

        // 保存本地分析结果
        const { workspaceFile } = await saveLocalAnalysisResult(
          item,
          fileFingerprint,
          processResult,
          existingBasicData.category || null,
          finalSmartName,
          enhancedInfo.fileType,
          thumbnailRelativePath,
          currentWorkspaceId,
          timer,
          this.collectAnalysisStats.bind(this),
          false,
          dimResult?.groupingReason,
          dimResult?.groupingConfidence,
          undefined, // markitdownBenchmark
          gpuCompletionStage,
          cpuSkipped,
          undefined, // stage1Benchmark
          coreNameSource,
          null
        )

        const existingMagikaGroup =
          typeof existingBasicData.category === 'string'
            ? existingBasicData.category
            : existingBasicData.category?.group || null

        const gpuRetagEpoch = bumpRetagEpoch(db, fileFingerprint)
        const validateGpuRetagEpoch = () =>
          validateRetagEpochStrict(db, fileFingerprint, gpuRetagEpoch)

        // 运行找补裁决器：将 CPU 既定事实标签与 AI 推理标签合并，物理事实绝对覆盖，全量无损入库（打破 8 个上限限制）
        // resolveControlledCode：中文词形优先反查 Omni 语义包（omw.* > builtin.*），禁止无脑 _ext / 冒号 code
        // Fix-14 / ADR-0074：通过 preResolveAndReconcileTags 统一收口回源与落库，强制共享 authors / fileGroup / keywords。
        await preResolveAndReconcileTags(
          {
            db,
            fileFingerprint,
            filePath,
            onRetagCompleted: createRetagCompletedHandler(filePath, fileFingerprint),
            retagTransport: (payload, timeoutMs, signal) =>
              omniClient.tagText(payload, timeoutMs, signal),
            mediaKind: resolveRetagMediaKind(existingMagikaGroup),
            clearTagGroups: ['ai'],
            retagEpoch: gpuRetagEpoch,
            validateRetagEpoch: validateGpuRetagEpoch,
            abortSignal: signal,
            forceReanalyze: item.forceReanalyze === true,
            preflightContext,
            dimResult,
            multimodalContent: processResult?.multimodalContent,
            authors:
              (baseMetadata?.author ? [baseMetadata.author] : undefined) ||
              baseMetadata?.authors ||
              baseMetadata?.document?.authors,
            language: baseMetadata?.language,
            fileGroup: existingMagikaGroup,
            extension: path.extname(filePath).replace(/^\./, '').toLowerCase(),
            resolveControlledCode: (lemma: string) =>
              databaseService.findTagCodeByLemma(lemma)?.tagCode
          },
          executeProTagReconciliation,
          {
            authors: [baseMetadata?.author, (baseMetadata as any)?.authors].flat().filter(Boolean),
            keywords: [
              ...((baseMetadata?.keywords as string[] | undefined) || []),
              ...((baseMetadata as any)?.key_bert_keywords || [])
            ]
          }
        )

        // 标签仲裁完成后再执行命名模板后处理渲染，确保 CPU 事实标签与 AI 标签均可被 {TAG:...} 命中
        await this.applyEffectiveNamingTemplatePostReconciliation({
          db,
          fileFingerprint,
          filePath,
          coreSmartName,
          origExt,
          stats: currentStats,
          processResult,
          dimResult,
          fallbackDirectoryContext: directoryContext
        })

        queueFtsSync(fileFingerprint)

        // 工单 05 终态 A（GPU 复用）：标签落库 + FTS 同步后固化 canonical 语义文本/向量。
        // canonical 失败不阻断 completed（服务内部写 failed + warn）。
        await solidifyCanonicalForTerminal('gpu_reuse', fileFingerprint)

        // 从数据库捞取合并后的全量 analysisStats（包含 CPU 阶段 1/2 + GPU 阶段 3/4）推送给前端 UI
        let finalMergedStats: any = null
        try {
          const dbMergedRow = db
            .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
            .get(fileFingerprint) as { analysis_stats?: string } | undefined
          if (dbMergedRow?.analysis_stats) {
            finalMergedStats = JSON.parse(dbMergedRow.analysis_stats)
          }
        } catch (e) {
          logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 回捞合并后的 analysis_stats 失败:', e)
        }

        if (!finalMergedStats) {
          finalMergedStats = await this.collectAnalysisStats(timer, effectiveParams.analysisMode)
        }

        timer.printSummary()
        this.updateItemStatus(item.id, 'completed', 100, undefined, {
          analysisStats: finalMergedStats
        })
        return
      }

      // 获取现有物理文件记录 (V2.2 架构：通过 workspace_id + path 查询)
      const existingWorkspaceFile = this.selectWorkspaceFileStmt.get(
        currentWorkspaceId,
        filePath
      ) as any

      let fileFingerprint = existingWorkspaceFile?.file_fingerprint || '0'.repeat(32)
      const isLocallyAnalyzed = existingWorkspaceFile?.is_analyzed === 1

      logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 文件状态检查: ${item.name}`, {
        isLocallyAnalyzed,
        forceReanalyze: item.forceReanalyze,
        fileFingerprint: fileFingerprint.substring(0, 8) + '...'
      })

      const dbMtime = existingWorkspaceFile
        ? new Date(existingWorkspaceFile.modified_at).getTime()
        : 0
      const currentMtime = currentStats.mtime.getTime()
      const dbSize = existingWorkspaceFile?.size || 0
      const currentSize = currentStats.size

      const isTempHash = fileFingerprint.startsWith('temp_') || fileFingerprint === '0'.repeat(32)
      const metadataMismatched = dbMtime !== currentMtime || dbSize !== currentSize
      const needsNewHash = isTempHash || metadataMismatched || !existingWorkspaceFile
      let magikaCategory: MagikaCategory | null = null

      // ========== 第一阶段：文件指纹与复用判定 ==========
      this.updateItemStatus(item.id, 'analyzing', 2, undefined, { analysisStage: 1 })
      timer.start('hashAndTypeIdentification')
      const tStage1Start = Date.now()

      let initialMetadata: any = {}
      let stage1FingerprintMs = 0
      let stage1LocalReuseMs = 0
      let stage1CloudReuseMs = 0

      if (needsNewHash) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 准备计算真实文件指纹: ${item.name}${isTempHash ? ' (替换临时ID)' : ''}${metadataMismatched ? ' (元数据已变动)' : ''}`
        )

        // 1. 哈希计算：文件标识基石，3s 超时防护
        const tFpStart = Date.now()
        try {
          fileFingerprint = await Promise.race([
            calculateFileFingerprint(filePath),
            new Promise<string>((_, reject) =>
              setTimeout(
                () => reject(createTimeoutError('文件哈希计算超时(3s)，文件可能损坏或被占用')),
                3000
              )
            )
          ])
          stage1FingerprintMs = Date.now() - tFpStart
        } catch (err) {
          stage1FingerprintMs = Date.now() - tFpStart
          throw err
        }

        const { fileType: initialFileType, smartName: initialSmartName } = this.getEnhancedFileInfo(
          path.basename(filePath),
          item.type,
          filePath,
          null
        )

        // 更新数据库中文件的真实哈希（单事务原子落库 + 限定 workspace_id 防跨工作区误写）
        try {
          const writeStage1Fingerprint = () => {
            // 1. 确保 files 表中有对应基础记录 (必须先插入父表，满足外键约束)
            db.prepare(
              `INSERT INTO files (file_fingerprint, smart_name, size, extension, created_at, modified_at, accessed_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(file_fingerprint) DO UPDATE SET
                 smart_name = COALESCE(files.smart_name, excluded.smart_name)`
            ).run(
              fileFingerprint,
              initialSmartName,
              currentStats.size,
              normalizeFileExtension(initialFileType),
              new Date(currentStats.birthtime).toISOString(),
              new Date(currentStats.mtime).toISOString(),
              new Date(currentStats.atime).toISOString()
            )

            // 2. 确保 file_contents 表中有对应指纹记录
            db.prepare(`INSERT OR IGNORE INTO file_contents (file_fingerprint) VALUES (?)`).run(
              fileFingerprint
            )

            // 3. 更新物理文件关联的真实指纹（按 workspace_id + path 精确限定）
            const nowIso = new Date().toISOString()
            if (currentWorkspaceId != null) {
              db.prepare(
                `UPDATE workspace_files SET 
                  file_fingerprint = ?, 
                  modified_at = ?,
                  accessed_at = ?
                WHERE workspace_id = ? AND path = ?`
              ).run(fileFingerprint, nowIso, nowIso, currentWorkspaceId, filePath)
            } else {
              db.prepare(
                `UPDATE workspace_files SET 
                  file_fingerprint = ?, 
                  modified_at = ?,
                  accessed_at = ?
                WHERE path = ?`
              ).run(fileFingerprint, nowIso, nowIso, filePath)
            }
          }
          if (typeof db.transaction === 'function') {
            db.transaction(writeStage1Fingerprint)()
          } else {
            writeStage1Fingerprint()
          }

          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 阶段1完成，已更新指纹与基础信息: ${item.name} (${fileFingerprint.substring(0, 8)}...), 耗时: ${stage1FingerprintMs}ms`
          )
        } catch (updateError) {
          logger.warn(LogCategory.ANALYSIS_QUEUE, `[分析队列] 更新哈希失败: ${updateError}`)
        }
      } else {
        // 复用已有指纹判定
        stage1LocalReuseMs = Math.max(Date.now() - tStage1Start, 1)
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 阶段1完成，复用已有指纹与基础信息: ${item.name} (${fileFingerprint.substring(0, 8)}...), 耗时: ${stage1LocalReuseMs}ms`
        )
      }

      // ========== 阶段 1 复用判定（本地 SQLite 查询与云端缓存查询） ==========
      let cloudCachedData: any = null
      let isCloudCache = false

      if (!isPrivate) {
        this.updateItemStatus(item.id, 'analyzing', 5)

        // 缓存直出规则：
        // 1. 仅「未分析过」且「非重新分析」的文件允许走缓存直出；
        // 2. 文件已分析（isLocallyAnalyzed === true）或用户触发重新分析（forceReanalyze === true）时，
        //    严禁从服务器/本地内容缓存直出，必须进入 Stage 2/3 重新分析。
        // 3. 服务器云端缓存仅对极速目录（isSpeedy）开放。
        const canUseCache = !isLocallyAnalyzed && item.forceReanalyze !== true
        const shouldSkipCache = item.forceReanalyze === true || analysisMode !== 'full'

        if (!shouldSkipCache && canUseCache) {
          if (
            fileFingerprint &&
            !fileFingerprint.startsWith('temp_') &&
            fileFingerprint !== '0'.repeat(32)
          ) {
            // 本地缓存查询
            const tLocalStart = Date.now()
            try {
              const localCachedFile =
                await databaseService.getAnalyzedFileByContentHash(fileFingerprint)
              stage1LocalReuseMs = Date.now() - tLocalStart
              if (localCachedFile) {
                logger.debug(
                  LogCategory.ANALYSIS_QUEUE,
                  `[分析队列] 命中本地内容缓存: ${item.name}, 查询耗时: ${stage1LocalReuseMs}ms`
                )
                const tags = await databaseService.getFileTagsByFileId(fileFingerprint)
                cloudCachedData = { ...localCachedFile, tags }
              }
            } catch (localError) {
              stage1LocalReuseMs = Date.now() - tLocalStart
              logger.error(
                LogCategory.ANALYSIS_QUEUE,
                `[分析队列] 本地缓存检查失败: ${item.name}`,
                localError
              )
            }

            // 云端缓存查询 (仅限极速目录且文件未分析)
            if (!cloudCachedData && isSpeedy) {
              const tCloudStart = Date.now()
              try {
                cloudCachedData = await cloudAnalysisService.checkCloudCache(
                  fileFingerprint,
                  language
                )
                if (cloudCachedData) {
                  logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 命中云端缓存: ${item.name}`)
                  isCloudCache = true
                }
              } catch (cloudError) {
                logger.error(
                  LogCategory.ANALYSIS_QUEUE,
                  `[分析队列] 云端缓存检查失败: ${item.name}`,
                  cloudError
                )
              }
            }
          }
        }
      }

      if (cloudCachedData) {
        logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 应用缓存数据: ${item.name}`)
        this.updateItemStatus(item.id, 'analyzing', 50)

        try {
          await this.saveCloudResultToDB(
            item,
            fileFingerprint,
            cloudCachedData,
            isCloudCache,
            currentWorkspaceId
          )
          this.updateItemStatus(item.id, 'completed', 100, undefined, { fromCache: true })
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 项目分析完成 (缓存命中): ${item.name}`
          )
          timer.end('应用缓存数据')
          return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'cache_hit' } : undefined
        } catch (saveError) {
          logger.error(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 保存缓存数据失败，降级为正常分析: ${item.name}`,
            saveError
          )
          cloudCachedData = null
        }
      }

      // 获取现有基础数据
      const existingBasicData = reuseBasicAnalysisData
        ? this.getExistingBasicData(db, fileFingerprint, currentWorkspaceId, filePath)
        : {}

      // 如果不是新哈希，且没有 magikaCategory，尝试从数据库中捞取（或复用）
      if (!magikaCategory) {
        if (existingBasicData.category) {
          magikaCategory = existingBasicData.category
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[复用数据] 已复用文件类型 (Magika): ${item.name}`
          )
        } else if (existingWorkspaceFile) {
          const row = db
            .prepare('SELECT file_group FROM files WHERE file_fingerprint = ?')
            .get(fileFingerprint) as { file_group?: string }
          if (row?.file_group) {
            try {
              magikaCategory = JSON.parse(row.file_group)
            } catch (e) {
              logger.warn(LogCategory.FILE_ANALYSIS, '[文件处理器] 解析 Magika 分类 JSON 失败:', e)
            }
          }
        }
      }

      timer.end('hashAndTypeIdentification')

      let { fileType: enhancedFileType, smartName: enhancedSmartName } = this.getEnhancedFileInfo(
        item.name,
        item.type,
        filePath,
        magikaCategory
      )

      let contentResult: { content: string; metadata: any } = { content: '', metadata: {} }
      let thumbnailRelativePath: string | undefined = undefined
      let directoryContext: any = null
      // MarkitdownServer 提取阶段细分耗时（来自响应 time_ms/benchmark）
      let markitdownBenchmark: MarkitdownBenchmark | undefined = undefined

      // [SLICE-04] 统一从入口锁定的 effectiveConfig 解构，彻底清除对 ConfigOrchestrator 的 4 项悬空读取
      const {
        extractPages,
        maxDocumentOcrItems: maxDocOcrItems,
        ocrModelSize,
        maxContentSizeKb,
        videoAsrDurationSec,
        audioAnalysisDurationSec,
        videoSoftTokenBudget: effectiveVideoSoftTokenBudget,
        videoFrameQuotaMax: effectiveVideoFrameQuotaMax,
        videoCutSensitivity: effectiveVideoCutSensitivity,
        enableOfficeCover
      } = effectiveParams

      // 核心原则：无后缀文件必须优先通过 Magika 分析后确定推导后缀，全流程统一依据推导后缀处理
      let effectiveExt = path.extname(filePath).toLowerCase()
      if (!effectiveExt && magikaCategory) {
        try {
          const catObj =
            typeof magikaCategory === 'string' ? JSON.parse(magikaCategory) : magikaCategory
          const magikaExt = catObj?.extensions?.[0] || catObj?.label || catObj?.group
          if (magikaExt && magikaExt !== 'empty' && magikaExt !== 'undefined') {
            effectiveExt = magikaExt.startsWith('.')
              ? magikaExt.toLowerCase()
              : `.${magikaExt.toLowerCase()}`
          }
        } catch {
          // 容错
        }
      }
      const effectiveVirtualPath =
        effectiveExt && !filePath.toLowerCase().endsWith(effectiveExt)
          ? `${filePath}${effectiveExt}`
          : filePath

      const isImage = isCategory(effectiveVirtualPath, FileCategory.IMAGE)
      const isNativeImage = isImage && BROWSER_NATIVE_IMAGE_EXTS.includes(effectiveExt)

      // ========== 目录上下文不在 CPU 阶段获取（架构约束，勿移回此处） ==========
      // CPU 阶段（stage1 基础身份 → stage2 内容提取）只做与文件自身相关的纯提取，
      // 不依赖任何目录级语义，因此目录上下文一律推迟到 CPU 阶段结束之后、AI 阶段之前获取：
      //   - 并行流水线：由本函数 phase === 'gpu' 分支在进入 AI 推理前统一获取
      //   - 串行流水线：由本函数 AI 分析入口之前统一获取
      // 历史实现曾在此处（stage1 与 stage2 之间）触发目录 AI 分析，使 CPU 阶段出现 AI 调用，
      // 日志上表现为「阶段1完成后直接出现 AI 推理」，被误读为跳过 stage2；故移除。

      // ========== 第二阶段：内容提取与文本转换 ==========
      this.updateItemStatus(item.id, 'analyzing', 10, undefined, { analysisStage: 2 })

      // 单调递增进度上报器：合并「时间估算」与「切片完成」两类来源，保证进度永不回退。
      // 背景：长视频 stage2 耗时是其它 stage 的数倍，且 0 号切片是一次性 perceive() 调用，
      // 引擎内部抽帧期间主进程无法介入，若只在切片完成时上报，进度会长期卡死在 10%。
      let reportedPct = 10
      let videoCreepTimer: ReturnType<typeof setInterval> | null = null
      const pushVideoProgress = (pct: number, slices?: { done: number; total: number }): void => {
        if (signal?.aborted || item.status === 'completed' || item.status === 'failed') return
        const next = Math.max(reportedPct, Math.min(100, Math.round(pct)))
        if (next === reportedPct) return
        reportedPct = next
        this.updateItemStatus(item.id, 'analyzing', next, undefined, {
          analysisStage: 2,
          analysisStats: {
            analysis_stage: 2,
            ...(slices
              ? {
                  video_completed_slices: slices.done,
                  video_total_slices: slices.total
                }
              : {})
          }
        })
      }

      const magikaGroup =
        typeof magikaCategory === 'string' ? magikaCategory : magikaCategory?.group

      // ========== 并行内容提取与文本转换 ==========
      timer.start('markitdownServerExtraction')

      const extractFileCategory = getFileCategory(effectiveVirtualPath)
      const isPlainTextOrCode =
        extractFileCategory === FileCategory.TEXT || extractFileCategory === FileCategory.CODE
      // 音视频文件：需传递 enableAudioTranscript + audioAnalysisDuration 给 Omni，触发 SenseVoice 转录
      const isAudioOrVideo =
        extractFileCategory === FileCategory.AUDIO || extractFileCategory === FileCategory.VIDEO
      const isVideo = extractFileCategory === FileCategory.VIDEO
      // 语音识别时长：参与 Omni 侧 90s 向量预算求解（ASR 成本 = min(A, 可分析时长)·r）
      // 视频文件与纯音频解耦：视频优先读取专属 VIDEO_ASR_DURATION，纯音频读取全局 AUDIO_ANALYSIS_DURATION
      const audioAnalysisDuration = isVideo
        ? videoAsrDurationSec
        : isAudioOrVideo
          ? audioAnalysisDurationSec
          : undefined
      // 抽帧间隔已从设置页移除：由引擎按预算自决（内部下限 1.0s，长视频自动放大），不再读配置
      const videoFrameIntervalSeconds = undefined
      const videoSoftTokenBudget = isVideo ? effectiveVideoSoftTokenBudget : undefined
      const isFreeUser = await this.getCachedIsFreeUser()
      // 免费会员封顶前 300 秒视界（ISS-01 / ISS-42），Pro 用户为 undefined 全片分析
      const videoMaxAnalyzeSec = isVideo && isFreeUser ? 300 : undefined

      // 0. 统一调用 Omni 原生引擎进行端到端内容与元数据提取（覆盖文档、图片、纯文本、代码、音视频、字体等所有格式并输出真实 Benchmark）
      //
      // 这是 simple 模式下最耗时的环节，且 Omni 为原生调用、无法被 AbortSignal 打断。
      // 因此在启动提取前必须检查中止信号，确保用户点击暂停后不再开始新的提取任务。
      this.throwIfAborted(signal)

      // 检查全局公共资源池（及历史工作区缓存）是否已有缩略图，实现跨工作目录复用
      const existingThumbCheck = fileFingerprint
        ? await thumbnailService.hasThumbnail(rootWorkspaceDir?.path, fileFingerprint)
        : { exists: false, relativePath: '', absolutePath: '' }

      // 旧切片清理改为在提取成功后按窗口区间事务性替换，防止崩溃丢数据与跨窗口误删 (ISS-74)

      const existingSegments = isVideo ? databaseService.getVideoSegments(fileFingerprint) : []
      const existingSegMap = new Map(existingSegments.map(s => [s.segment_index, s]))

      const anydocStartTime = Date.now()
      let seg0ChunksReplaced = false
      let anydocResult: AnydocResult = {
        content: '',
        assets: [],
        metadata: undefined,
        benchmark: undefined
      }

      const videoFrameQuotaMax = isVideo ? effectiveVideoFrameQuotaMax : 60
      const videoCutSensitivity = isVideo ? effectiveVideoCutSensitivity : 'medium'
      // [V11-01] classic_light 禁写 file_video_segments 且禁调 computeVideoVisualParamsHash(0)：
      // 否则会生成 v1_60_... 脏指纹，用户后续切 gemma_unified 时永久跳过帧向量提取。
      // 严格仅受画面提取与表征参数影响，杜绝纯音频 Key 误污染视频切片指纹 (ISS-65)
      const paramsHash =
        isVideo && capabilities.videoVisualAnalysisEnabled
          ? computeVideoVisualParamsHash(
              videoFrameQuotaMax,
              videoSoftTokenBudget ?? 140,
              videoCutSensitivity as any
            )
          : ''

      // 0 号切片处理 (名义 0 ~ 300s，支持降档不失效与升级重提取，ISS-65)
      // 守卫：当用户强制重提且关闭复用，或 file_contents 基础元数据已被清空时，禁止空壳复用 seg_0 跳过 perceive；
      // 注意：当 reuseBasicAnalysisData=false 且并非 forceReanalyze（如暂停后恢复续跑）时，existingBasicData 为空对象，
      // 须按需回查数据库真实 metadata，避免误判已完成的 seg_0 不可复用。
      const seg0 = existingSegMap.get(0)
      const isReanalyzeFlow = item.forceReanalyze === true || isLocallyAnalyzed
      const reuseContentExtraction = isReanalyzeFlow && reuseBasicAnalysisData === true
      const forceRebuildSegments = item.forceReanalyze === true && !reuseBasicAnalysisData
      const persistedBasicDataForSeg0 =
        !forceRebuildSegments &&
        isVideo &&
        (!existingBasicData?.metadata || Object.keys(existingBasicData.metadata).length === 0)
          ? this.getExistingBasicData(db, fileFingerprint, currentWorkspaceId, filePath)
          : existingBasicData
      const hasReusableBaseMetadata = Boolean(
        persistedBasicDataForSeg0?.metadata &&
        Object.keys(persistedBasicDataForSeg0.metadata).length > 0
      )
      // 重新分析流必须经过 Stage 2 感知与标签提取，不得因 seg0Completed 整体跳过 perceive
      const seg0Completed =
        !isReanalyzeFlow &&
        !forceRebuildSegments &&
        hasReusableBaseMetadata &&
        isVideoSegmentReusable(seg0, paramsHash)

      // 「重新分析时复用数据」仅跳过文件内容萃取（文档正文解析、图片 OCR、音视频 ASR），
      // 绝不跳过 Stage 2 标签提取（视觉/NSFW/事实/融合标签）以及 Stage 3 智能命名、描述和 AI 标签生成。
      const canSkipContentExtraction =
        reuseContentExtraction &&
        (isImage
          ? Boolean(
              existingBasicData.ocr !== undefined ||
              (existingBasicData.metadata && Object.keys(existingBasicData.metadata).length > 0)
            )
          : isAudioOrVideo
            ? Boolean(
                existingBasicData.asr !== undefined ||
                (existingBasicData.metadata && Object.keys(existingBasicData.metadata).length > 0)
              )
            : Boolean(existingBasicData.content && existingBasicData.content.trim().length > 0))

      // 免费用户按视频总长 60%（保底 3s，封顶 300s）动态计算 0 号切片上限；Pro 用户固定首片 300s
      let preProbedDuration = 0
      if (isVideo && isFreeUser && capabilities.videoVisualAnalysisEnabled && !seg0Completed) {
        preProbedDuration = resolveVideoDurationSec(persistedBasicDataForSeg0?.metadata)
        if (preProbedDuration <= 0) {
          try {
            const extractedMeta = await omniService.extractMetadataFull(filePath)
            preProbedDuration = resolveVideoDurationSec(extractedMeta)
          } catch (probeErr) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 免费版视频前置探针获取时长失败，兜底按 300s 上限执行: ${filePath}`,
              probeErr
            )
          }
        }
      }
      const seg0AnalyzeCapSec = isFreeUser ? computeFreeVideoAnalyzeCapSec(preProbedDuration) : 300
      const seg0PlannedEndSec =
        preProbedDuration > 0 ? Math.min(preProbedDuration, seg0AnalyzeCapSec) : seg0AnalyzeCapSec

      if (isVideo && capabilities.videoVisualAnalysisEnabled && !seg0Completed) {
        try {
          if (seg0) {
            databaseService.resetEmptyCompletedVideoSegment(fileFingerprint, 0)
          }
          databaseService.upsertVideoSegment({
            id: `${fileFingerprint}_seg_0`,
            fileId: fileFingerprint,
            segmentIndex: 0,
            startPtsSec: 0,
            endPtsSec: seg0PlannedEndSec,
            paramsHash,
            status: 'pending'
          })
          databaseService.markVideoSegmentProcessing(fileFingerprint, 0)
        } catch (e) {
          logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 0号视频片段登记失败:', e)
        }
      }

      try {
        if (!seg0Completed) {
          let enableAudioTranscript: boolean | undefined = undefined
          let shouldRunAsr = false
          let targetAsrSec = 0
          if (isAudioOrVideo) {
            try {
              const asrMod = modularResourceService.getActiveModuleBySlot('voice_asr')
              if (asrMod) {
                enableAudioTranscript = true
              } else {
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  `[分析队列] 未激活 ASR 插件，跳过音视频字幕提取 (可前往插件中心安装 ASR 语音模型): ${filePath}`
                )
              }
            } catch (asrSlotErr) {
              // 严禁异常时误启 ASR：异常一律返回 false 并显式上报（AGENTS.md 禁止静默降级 / `OBS-05`）
              enableAudioTranscript = false
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[分析队列] ASR 插件槽位查询失败，安全跳过语音转录: ${filePath}`,
                asrSlotErr
              )
            }

            // [OBS-05] 纵深防御：ASR 总开关 + 有效时长 + 插件激活三者缺一不可，
            // 避免 Rust `enable_asr.unwrap_or(true)` 默认开启在关闭 ASR 的工作区误唤醒模型。
            // 重新分析且启用「复用数据」跳过内容萃取时，同样跳过 ASR 转录，复用已有 ASR 文本。
            targetAsrSec = isVideo ? videoAsrDurationSec : audioAnalysisDurationSec
            shouldRunAsr =
              !canSkipContentExtraction &&
              capabilities.asrEffectivelyEnabled &&
              enableAudioTranscript === true &&
              targetAsrSec > 0
            enableAudioTranscript = shouldRunAsr
            if (shouldRunAsr) {
              try {
                fileAsrLease = moduleHibernationCoordinator.acquireAsrActiveLease()
              } catch (asrExpectErr) {
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  '[分析队列] 申请 ASR 活跃租约失败:',
                  asrExpectErr
                )
              }
            }

            if (shouldRunAsr) {
              try {
                moduleHibernationCoordinator.notifyModuleResident('asr-sensevoice-onnx')
                moduleHibernationCoordinator.cancelIdleHibernation('analysis_suite')
                logger.info(
                  LogCategory.ANALYSIS_QUEUE,
                  `[HibernationDiag] 音视频字幕提取触发，已通知 asr-sensevoice-onnx 常驻: ${filePath}`
                )
              } catch (err) {
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  '[HibernationDiag] 通知 asr-sensevoice-onnx 失败:',
                  err
                )
              }
            }
          }

          // 0 号切片是一次性 perceive()，引擎内部抽帧/感知期间主进程无法介入，可能持续数分钟。
          // 启动「时间渐近」进度爬升：10% 起步、约 4 分钟内缓慢逼近上限 60%，给用户可见的生命迹象。
          // 切片完成上报会取 max 覆盖，故爬升不会压过真实的切片进度。
          if (isVideo && capabilities.videoVisualAnalysisEnabled) {
            const creepStart = Date.now()
            const CREEP_CAP_PCT = 60
            const CREEP_TOTAL_MS = 4 * 60 * 1000
            videoCreepTimer = setInterval(() => {
              const elapsed = Date.now() - creepStart
              // 用 1 - e^-t 平滑渐近，避免线性到达后卡满在 60% 造成"快好了"的错觉
              const ratio = 1 - Math.exp(-elapsed / (CREEP_TOTAL_MS / 3))
              pushVideoProgress(10 + (CREEP_CAP_PCT - 10) * ratio)
            }, 3000)
          }

          const perceiveOptions = {
            language,
            // 音视频文件在 0 号切片根据 ASR 插件激活状态启用语音转录，并传递配置的截取时长
            enableAudioTranscript,
            // [OBS-05] 非音视频 / 关闭 ASR / 时长 0 时同步显式传双时长 0，形成双保险
            videoAsrDurationSec: shouldRunAsr && isVideo ? targetAsrSec : 0,
            audioAnalysisDuration: shouldRunAsr && !isVideo ? targetAsrSec : 0,
            // 全参数直传：杜绝下游回退通道丢失工作区 effectiveConfig
            enableImageOcr:
              canSkipContentExtraction && isImage ? false : effectiveParams.enableImageOcr,
            ocrModelSize: effectiveParams.ocrModelSize,
            maxDocumentOcrItems: effectiveParams.maxDocumentOcrItems,
            extractPages: effectiveParams.extractPages,
            maxContentSizeKb: effectiveParams.maxContentSizeKb,
            enableOfficeCover: effectiveParams.enableOfficeCover,
            enableVisualTags: true,
            enableVideoVisualAnalysis: capabilities.videoVisualAnalysisEnabled,
            enableNsfwPerception: capabilities.nsfwEffectivelyEnabled,
            enableFacePerception: capabilities.faceEffectivelyEnabled,
            videoFrameQuotaMax,
            videoCutSensitivity,
            videoFrameIntervalSeconds: videoFrameIntervalSeconds,
            videoSoftTokenBudget: videoSoftTokenBudget,
            videoAnalyzeStartSec: 0,
            videoMaxAnalyzeSec: seg0AnalyzeCapSec, // 免费版按 60% 动态上限 (<=300s)，Pro 首片严格封顶 300s (FIN-04)
            enableTextAnalysis: true,
            generateThumbnail: !existingThumbCheck.exists,
            fileFingerprint,
            // [V11-01] 必须传 effective 模式的 isAiStageEnabled，simple 下为 false 保留 CPU 5W 机械名
            skip5wSynthesis: isAiStageEnabled(effectiveParams.analysisMode),
            skipContentExtraction: canSkipContentExtraction ? true : undefined,
            preExtractedContent:
              canSkipContentExtraction && !isImage && !isAudioOrVideo
                ? existingBasicData.content
                : undefined,
            preExtractedOcr:
              canSkipContentExtraction && isImage ? existingBasicData.ocr : undefined,
            preExtractedAsr:
              canSkipContentExtraction && isAudioOrVideo ? existingBasicData.asr : undefined,
            signal
          }

          let seg0DegradedRecord: VideoDegradedRecord | null = null
          if (isVideo && capabilities.videoVisualAnalysisEnabled) {
            const targetFilePath: string = filePath
            const videoBudget = resolveAnalysisTimeoutBudget(
              targetFilePath,
              undefined,
              true,
              undefined,
              {
                videoFrameQuotaMax,
                videoSoftTokenBudget,
                videoAsrDurationSec: shouldRunAsr ? targetAsrSec : 0
              }
            )
            const effectiveCpuCapMs = Math.max(videoBudget.cpuCapMs, videoBudget.totalMs - 20000)
            const perceiveOutcome = await runVideoPerceiveWithDegradedRetry<AnydocResult>(
              () =>
                anydocService
                  .perceive(targetFilePath, {
                    ...perceiveOptions,
                    perceiveTimeoutSec: effectiveCpuCapMs / 1000
                  })
                  .catch((err): AnydocResult => {
                    if (err instanceof OmniPerceptionHttpError) {
                      throw err
                    }
                    logger.warn(
                      LogCategory.ANALYSIS_QUEUE,
                      `[Omni/anydoc] 0号切片提取失败: ${err.message}`
                    )
                    return { content: '', assets: [], metadata: undefined, benchmark: undefined }
                  }),
              {
                filePath: targetFilePath,
                perceiveTimeoutSec: effectiveCpuCapMs / 1000,
                asrEstSec: shouldRunAsr ? targetAsrSec : 0,
                signal
              }
            )
            anydocResult = perceiveOutcome.result
            seg0DegradedRecord = perceiveOutcome.degradedRecord
          } else {
            anydocResult = await anydocService.perceive(filePath, perceiveOptions).catch(err => {
              if (err instanceof OmniPerceptionHttpError) {
                throw err
              }
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[Omni/anydoc] 0号切片提取失败: ${err.message}`
              )
              return { content: '', assets: [], metadata: undefined, benchmark: undefined }
            })
          }

          if (isVideo && seg0DegradedRecord) {
            // Spec v1.7.3 §2.4.2：收到 visual_skipped_budget（budget_structural 或 pre_elapsed 重试超限）
            // 严禁写入 completed 或回退 pending，直落 failed 并记录 analysis_degraded 诊断元数据
            try {
              databaseService.markVideoSegmentTerminalFailed(
                fileFingerprint,
                0,
                serializeVideoDegradedMetadata(seg0DegradedRecord)
              )
            } catch (e) {
              logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 0号视频片段降级落库失败:', e)
            }
            if (videoCreepTimer) {
              clearInterval(videoCreepTimer)
              videoCreepTimer = null
            }
            this.updateItemStatus(item.id, 'failed', 100, seg0DegradedRecord.userMessage, {
              analysisStatus: 'analysis_degraded',
              degradedMetadata: {
                perceive_timeout_sec: seg0DegradedRecord.perceive_timeout_sec,
                asr_est_sec: seg0DegradedRecord.asr_est_sec,
                degraded_reason: seg0DegradedRecord.degraded_reason
              }
            })
            return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
          }

          if (isVideo) {
            try {
              const actualDurAfterPerceive =
                resolveVideoDurationSec(anydocResult.metadata) || preProbedDuration
              const actualSeg0End =
                actualDurAfterPerceive > 0
                  ? Math.min(actualDurAfterPerceive, seg0AnalyzeCapSec)
                  : seg0AnalyzeCapSec
              const cleanupEndSec = Math.max(actualSeg0End, seg0?.end_pts_sec ?? 0)
              const seg0Chunks = anydocResult.perception?.video_chunks || []
              const newChunkIndices = seg0Chunks.map(c => c.chunk_index ?? 0)

              // 仅清理不在新 chunks 中的旧区间孤儿向量，兼容态 1 (vector_saved=true) 且清除缩容尾段残留
              await cleanupOrphanedVideoChunksDiff(
                db,
                fileFingerprint,
                omniClient,
                0,
                cleanupEndSec,
                newChunkIndices
              )
              // [Issue 04 Step 3 / FIN-12] 本段完成即区间替换 chunks，杜绝续跑丢前序段
              if (seg0Chunks.length > 0) {
                const seg0SamplingInterval =
                  anydocResult.perception?.video_sampling_interval_seconds ?? 1.0
                databaseService.replaceVideoChunksInRange(
                  fileFingerprint,
                  seg0Chunks.map(c => ({
                    fileFingerprint,
                    chunkIndex: c.chunk_index ?? 0,
                    startSec: c.start_sec ?? 0,
                    endSec: c.end_sec ?? 0,
                    repPtsSec: c.rep_pts_sec ?? c.start_sec ?? 0,
                    meta: c.meta || {},
                    samplingIntervalSeconds: seg0SamplingInterval
                  })),
                  0,
                  cleanupEndSec
                )
                seg0ChunksReplaced = true
              }
              if (seg0Chunks.length > 0) {
                databaseService.upsertVideoSegment({
                  id: `${fileFingerprint}_seg_0`,
                  fileId: fileFingerprint,
                  segmentIndex: 0,
                  startPtsSec: 0,
                  endPtsSec: actualSeg0End,
                  paramsHash,
                  status: 'processing'
                })
                databaseService.markVideoSegmentCompleted(fileFingerprint, 0, {
                  frameCount: seg0Chunks.length,
                  visualEmbeddedCount: seg0Chunks.length,
                  asrTranscriptChars: (anydocResult.audioTranscript || '').length,
                  paramsHash
                })
              } else if (capabilities.videoVisualAnalysisEnabled) {
                // 严禁零帧写 completed：否则下次复用判定会永久跳过感知（历史「瞬间完成但零切片」根因）
                const reason = 'perceive returned zero video chunks (seg 0)'
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  `[分析队列] 0号切片未产出任何画面，标记失败等待重提（不写 completed）: ${filePath}`
                )
                databaseService.markVideoSegmentFailedOrPending(fileFingerprint, 0, reason)
              }
            } catch (e) {
              logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 0号视频片段完成更新失败:', e)
            }
          }
        } else if (isVideo) {
          // seg_0 合法复用（如断点续跑 seg_1..seg_N）：回填已有 metadata 并初始化 video_chunks 容器，
          // 避免 anydocResult.metadata 为 undefined 导致 probedDuration=0 跳过后续 pending 切片派发
          const baseMetaSource =
            persistedBasicDataForSeg0?.metadata &&
            Object.keys(persistedBasicDataForSeg0.metadata).length > 0
              ? persistedBasicDataForSeg0.metadata
              : existingBasicData?.metadata
          let fallbackMeta = baseMetaSource ? { ...baseMetaSource } : {}
          if (resolveVideoDurationSec(fallbackMeta) <= 0) {
            try {
              const extractedMeta = await omniService.extractMetadataFull(filePath)
              if (extractedMeta && Object.keys(extractedMeta).length > 0) {
                fallbackMeta = { ...extractedMeta, ...fallbackMeta }
              }
            } catch (metaErr) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                '[分析队列] 0号切片复用时补捞视频时长元数据失败:',
                metaErr
              )
            }
          }
          anydocResult.metadata = fallbackMeta
          if (!anydocResult.perception) {
            anydocResult.perception = { video_chunks: [] } as any
          } else if (!Array.isArray(anydocResult.perception.video_chunks)) {
            anydocResult.perception.video_chunks = []
          }
        }

        // 视频切片流水线与断点续作调度 (升维架构：读时派生 + 一次性登记 + 24h物理防爆 + 尾片容差合并，FIN-01 / FIN-03 / FIN-14)
        // [V11-01] classic_light 彻底跳过视觉切片调度，杜绝空指纹永久投毒
        if (isVideo && capabilities.videoVisualAnalysisEnabled) {
          const probedDuration = resolveVideoDurationSec(anydocResult.metadata)
          if (probedDuration > 0) {
            // 24 小时物理防爆门禁 (FIN-03)：超过 24h 的异常视频全量置为 failed，不进入调度
            if (probedDuration > 86400) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[分析队列] 视频时长超出 24h 物理上限 (${probedDuration}s)，登记为 failed 终止调度: ${filePath}`
              )
              databaseService.upsertVideoSegment({
                id: `${fileFingerprint}_seg_0`,
                fileId: fileFingerprint,
                segmentIndex: 0,
                startPtsSec: 0,
                endPtsSec: 300,
                paramsHash,
                status: 'failed'
              })
              // 提前返回前清理时间渐近定时器，避免泄漏
              if (videoCreepTimer) {
                clearInterval(videoCreepTimer)
                videoCreepTimer = null
              }
              this.updateItemStatus(item.id, 'failed', 100, '视频时长超出24小时物理上限')
              return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
            }

            const effectiveFirstSliceCap =
              seg0Completed && seg0?.end_pts_sec && seg0.end_pts_sec > 0
                ? seg0.end_pts_sec
                : isFreeUser
                  ? computeFreeVideoAnalyzeCapSec(probedDuration)
                  : seg0AnalyzeCapSec
            const windows = buildVideoSegmentWindows(probedDuration, effectiveFirstSliceCap)
            const actualSeg0End = windows[0]?.endPtsSec ?? effectiveFirstSliceCap

            // 1. 登记或按需重置后续 pending 切片；seg0Completed 复用时严禁误删已有 seg_1
            for (const w of windows) {
              if (w.segmentIndex === 0) continue
              const existingSeg = existingSegMap.get(w.segmentIndex)
              const boundaryChanged =
                existingSeg &&
                (Math.abs(existingSeg.start_pts_sec - w.startPtsSec) > 0.01 ||
                  Math.abs(existingSeg.end_pts_sec - w.endPtsSec) > 0.01)
              if (!existingSeg) {
                databaseService.upsertVideoSegment({
                  id: `${fileFingerprint}_seg_${w.segmentIndex}`,
                  fileId: fileFingerprint,
                  segmentIndex: w.segmentIndex,
                  startPtsSec: w.startPtsSec,
                  endPtsSec: w.endPtsSec,
                  paramsHash,
                  status: 'pending'
                })
              } else if (
                !seg0Completed &&
                (existingSeg.status !== 'completed' || boundaryChanged)
              ) {
                databaseService.upsertVideoSegment({
                  id: `${fileFingerprint}_seg_${w.segmentIndex}`,
                  fileId: fileFingerprint,
                  segmentIndex: w.segmentIndex,
                  startPtsSec: w.startPtsSec,
                  endPtsSec: w.endPtsSec,
                  paramsHash,
                  status: 'pending',
                  resetStatusOnConflict: true
                })
              }
            }
            if (!seg0Completed && windows.length > 0) {
              databaseService.pruneVideoSegmentsFromIndex(fileFingerprint, windows.length)
            }

            // Spec §2.2：首段快速分析封顶 + 进度条对齐（analysis-queue-slice-progress-visualization-spec §3.2/§3.4）
            // 主队列仅完成 0 号切片并上报 videoTotalSlices=1 / 98%，立即释放主队列进入 Stage 3/4；
            // 剩余 k >= 1 切片已登记为 pending，由独立单切片后台回填器 VideoSegmentBackfillWorker 在空闲时静默补全。
            const VIDEO_PROGRESS_BASE = 10
            const VIDEO_PROGRESS_SPAN = 88
            const firstSliceDonePct = VIDEO_PROGRESS_BASE + VIDEO_PROGRESS_SPAN // 98%
            pushVideoProgress(firstSliceDonePct, { done: 1, total: 1 })
            if (windows.length > 1) {
              logger.debug(
                LogCategory.ANALYSIS_QUEUE,
                `[分析队列] 视频首段 (0~${actualSeg0End}s) 已完成，已登记剩余 ${windows.length - 1} 个待补切片交由空闲回填器接管: ${filePath}`
              )
            }
          }
        }
      } finally {
        // 视频处理块结束或异常退出：无条件停掉时间渐近爬升定时器，避免泄漏与异常后倒写 analyzing
        if (videoCreepTimer) {
          clearInterval(videoCreepTimer)
          videoCreepTimer = null
        }
      }

      const anydocDurationMs = Date.now() - anydocStartTime

      const anydocTextBytes = Buffer.byteLength(
        anydocResult.content || existingBasicData?.content || '',
        'utf8'
      )

      let generatedThumbnailOutPath: string | undefined = undefined

      // 1. 缩略图与目录上下文并行决策
      // 注意：此处 directoryContext 恒为 null —— 目录上下文已按架构约束推迟到 CPU 阶段
      // （stage1/stage2）结束之后获取，不在内容提取（stage2）内触发，故此处仅作槽位占位。
      const [, dirContext, thumbPath] = await Promise.all([
        Promise.resolve(null),
        Promise.resolve(directoryContext),

        // 缩略图决策：对于图片格式生成本地缩略图，文档类若已有 thumbnailPath 直接复用
        (async () => {
          if (existingBasicData.thumbnailPath) return existingBasicData.thumbnailPath

          // 物理磁盘优先复用检查：若全局 CAS 或历史目录已存在该文件指纹的缩略图，直接复用，不重复生成
          if (existingThumbCheck.exists) {
            return existingThumbCheck.absolutePath
          }

          if (isNativeImage) {
            // 浏览器原生格式：直接引用原图
            return path.relative(rootWorkspaceDir.path, filePath)
          }

          // 仅对 Sharp/NativeImage 可解码的图片格式做原尺寸转码；dwg/dxf/RAW 等 CAD 矢量与相机 RAW 格式无法被图像解码器读取，交给下方通用兜底路径
          if (isImage && isDecodableImage(effectiveVirtualPath)) {
            try {
              const thumbResult = await thumbnailService.getOrGenerateOriginalTranscodedImage(
                filePath,
                fileFingerprint,
                enhancedSmartName,
                rootWorkspaceDir?.path
              )
              return thumbResult.success ? thumbResult.absolutePath : undefined
            } catch (thumbErr) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[FileProcessor] 生成缩略图失败 (${item.name}):`,
                thumbErr
              )
              return undefined
            }
          }

          // PDF/Office/视频/多媒体等：统一通过 Omni 微服务获取封面缩略图，落盘至全局 CAS 目录
          if (fileFingerprint) {
            try {
              const outPath =
                await thumbnailService.ensureThumbnailPathForFingerprint(fileFingerprint)
              const success = await (thumbnailService as any).generateThumbnailFallback(
                filePath,
                outPath,
                String(existingWorkspaceFile?.id || ''),
                { skipIfExists: existingThumbCheck.exists, enableOfficeCover }
              )
              if (success) {
                return outPath
              }
            } catch (err: any) {
              logger.debug(
                LogCategory.ANALYSIS_QUEUE,
                `[FileProcessor] Omni 封面缩略图生成跳过: ${err?.message || err}`
              )
            }
          }

          return undefined
        })()
      ])

      directoryContext = dirContext

      // 提取完成，更新 Magika 分类 (优先使用 Omni 提取返回的 Magika)
      // 归一化读取 metadata.category / metadata.magika / perception.category / perception.magika，
      // 规避 Omni 跨版本字段漂移导致分类恒为 undefined（详见 resolveOmniMagikaCategory 注释）
      const omniCat = resolveOmniMagikaCategory(anydocResult)
      if (omniCat) {
        magikaCategory = omniCat
      }

      // 净化低置信度 Magika 结果，防止误判扩展名（如将 txt 识别为 ps1）
      magikaCategory = this.sanitizeMagikaCategory(magikaCategory, filePath)

      if (magikaCategory) {
        const magikaLabel =
          typeof magikaCategory === 'string'
            ? magikaCategory
            : magikaCategory.label || magikaCategory.group
        // 分类对象存在却既无 label 也无 group：属 Omni 契约缺失的明确信号，必须显式告警，
        // 严禁再以 "(undefined)" 静默打印 —— 该形态曾长期掩盖分类字段漂移。
        if (!magikaLabel) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] Magika 分类对象缺少 label/group，媒体分组事实将不可用: ${item.name} (${JSON.stringify(magikaCategory).slice(0, 200)})`
          )
        } else {
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] Magika 分类识别完成: ${item.name} (${magikaLabel})`
          )
        }
      }

      // 组装内容：完全统一使用 Omni 提取的内容 (已在 Rust 原生端内完成文本层与 PP-OCRv6 融合)
      let combinedContent = anydocResult?.content?.trim() || ''

      // OCR 视觉噪点与幻觉乱码清洗拦截（特别是图片 OCR 或无意义字符流）
      if (isImage && combinedContent) {
        if (isGibberishOcrText(combinedContent)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] OCR 识别文本判定为视觉噪点/乱码，已自动丢弃: ${item.name}`
          )
          combinedContent = ''
        }
      }

      // 感知内容兜底：Rust 端未融合到 markdown_content 时，
      // 将 perceive 返回的 OCR（图片）或音频转录（音视频）文本合并进 content，
      // 确保详情面板 OCR / 音频文本 Tab 有可展示的数据
      const isAudioVideoContent =
        isCategory(enhancedFileType, FileCategory.AUDIO) ||
        isCategory(enhancedFileType, FileCategory.VIDEO)
      if (!combinedContent.trim()) {
        if (isImage && anydocResult?.ocrText?.trim()) {
          combinedContent = anydocResult.ocrText.trim()
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] 感知 OCR 兜底合并进 content: ${item.name}, 长度: ${combinedContent.length}`
          )
        } else if (isAudioVideoContent && anydocResult?.audioTranscript?.trim()) {
          combinedContent = anydocResult.audioTranscript.trim()
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] 感知音频转录兜底合并进 content: ${item.name}, 长度: ${combinedContent.length}`
          )
        }
      }

      // 复用数据：Omni 未返回内容时（完全跳过或仅按需请求了缺失指标），回退到已有内容
      if (!combinedContent.trim() && existingBasicData.content && !isImage) {
        combinedContent = existingBasicData.content
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[复用数据] 复用已有文本内容: ${item.name}, 长度: ${combinedContent.length}`
        )
      }

      // 文本文件降级：如果 Omni 未返回任何内容（例如不支持的纯文本编码），使用 TextFileProcessor 作为兜底
      if (!combinedContent.trim() && !isImage) {
        try {
          const textProcessor = new TextFileProcessor()
          if (textProcessor.canProcess(path.basename(filePath), enhancedFileType)) {
            timer.start('文本提取')
            const textContent = await textProcessor.extractContentSafe(filePath)
            timer.end('文本提取')
            if (textContent) {
              combinedContent = textContent
              logger.debug(
                LogCategory.ANALYSIS_QUEUE,
                `[FileProcessor] TextFileProcessor 降级提取文本内容成功: ${item.name}, 长度: ${textContent.length}`
              )
            }
          }
        } catch (fallbackError) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] TextFileProcessor 降级提取失败: ${item.name}`,
            fallbackError
          )
        }
      }

      // ========== 阶段 1 细分耗时整合 ==========
      const stage1TotalMs =
        (typeof timer?.getPhases === 'function'
          ? timer.getPhases()['hashAndTypeIdentification']
          : undefined) ?? stage1FingerprintMs + stage1LocalReuseMs + stage1CloudReuseMs
      const stage1Benchmark: Stage1Benchmark = {
        totalMs: stage1TotalMs > 0 ? stage1TotalMs : stage1FingerprintMs,
        fingerprintMs: stage1FingerprintMs > 0 ? stage1FingerprintMs : undefined,
        localReuseMs: stage1LocalReuseMs > 0 ? stage1LocalReuseMs : undefined,
        cloudReuseMs: stage1CloudReuseMs > 0 ? stage1CloudReuseMs : undefined
      }

      // ========== 阶段 2 细分耗时整合 (Omni 端到端并行提取) ==========
      const omniBm = anydocResult?.benchmark
      const localTextMs =
        typeof timer?.getPhases === 'function'
          ? timer.getPhases()['contentExtraction'] || timer.getPhases()['文本提取']
          : 0

      const stage2MagikaMs = omniBm?.magika_ms
      const stage2MetadataMs = omniBm?.metadata_ms
      const stage2TagMs = omniBm?.tag_ms
      const stage2TextMs = anydocResult?.content?.trim()
        ? (omniBm?.text_ms ?? (localTextMs || undefined))
        : undefined
      const stage2OcrMs = omniBm?.ocr_ms
      // 先行消费即焚，防止 ?? 短路时 coverDurationMap 条目残留堆积
      const coverDurationMs = omniService.getLastCoverDurationMs?.(filePath)
      const stage2ThumbMs = omniBm?.thumbnail_ms ?? coverDurationMs

      // 阶段 2 耗时为各项并行任务的最大耗时 (含标签多模态最大耗时)
      const calculatedMaxParallelTotalMs = Math.max(
        stage2MagikaMs || 0,
        stage2MetadataMs || 0,
        stage2TagMs || 0,
        stage2TextMs || 0,
        stage2OcrMs || 0,
        stage2ThumbMs || 0
      )

      markitdownBenchmark = {
        ...(omniBm || {}),
        totalMs:
          omniBm?.total_ms ??
          (calculatedMaxParallelTotalMs > 0 ? calculatedMaxParallelTotalMs : anydocDurationMs),
        officePrePdfMs: undefined,
        magikaMs: stage2MagikaMs,
        metadataMs: stage2MetadataMs,
        tagMs: stage2TagMs,
        textMs: stage2TextMs,
        documentMs: undefined, // 彻底移除冗余正文
        ocrMs: stage2OcrMs,
        htmlMs: omniBm?.html_ms,
        thumbnailMs: stage2ThumbMs && stage2ThumbMs > 0 ? stage2ThumbMs : undefined,

        // 细分算子耗时（基础内容组）
        docParseMs: omniBm?.doc_parse_ms ?? (omniBm as any)?.docParseMs,

        // 细分算子耗时（标签生成组）
        clipMs: omniBm?.clip_ms ?? (omniBm as any)?.clipMs,
        clipEmbedMs: omniBm?.clip_embed_ms ?? (omniBm as any)?.clipEmbedMs,
        clipMutualMs: omniBm?.clip_mutual_ms ?? (omniBm as any)?.clipMutualMs,
        ramMs: omniBm?.ram_ms ?? (omniBm as any)?.ramMs,
        nsfwMs: omniBm?.nsfw_ms ?? (omniBm as any)?.nsfwMs,

        // 细分算子耗时（语义与多模态融合组）
        bekkoEmbedMs: omniBm?.bekko_embed_ms ?? (omniBm as any)?.bekkoEmbedMs,
        keybertMs: omniBm?.keybert_ms ?? (omniBm as any)?.keybertMs,
        slotSummaryMs: omniBm?.slot_summary_ms ?? (omniBm as any)?.slotSummaryMs,
        fusionMs: omniBm?.fusion_ms ?? (omniBm as any)?.fusionMs,

        // 细分算子耗时（画质与物理形态组）
        textDetectMs: omniBm?.text_detect_ms ?? (omniBm as any)?.textDetectMs,
        watermarkMs: omniBm?.watermark_ms ?? (omniBm as any)?.watermarkMs,
        mosaicMs: omniBm?.mosaic_ms ?? (omniBm as any)?.mosaicMs,
        aestheticMs: omniBm?.aesthetic_ms ?? (omniBm as any)?.aestheticMs,
        bwMs: omniBm?.bw_ms ?? (omniBm as any)?.bwMs
      }

      // [OBS-02] 统一消费入口锁定快照的 maxContentSizeKb，杜绝全局 ConfigOrchestrator 旁路串扰
      const finalMaxKb = maxContentSizeKb
      if (finalMaxKb > 0) {
        const maxBytes = finalMaxKb * 1024
        const currentContentBytes = Buffer.byteLength(combinedContent, 'utf8')

        if (currentContentBytes > maxBytes) {
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] 组合后文本总字节数(${currentContentBytes} B)超出配置上限，统一按 MAX_CONTENT_SIZE_KB (${finalMaxKb}KB = ${maxBytes} B) 进行 UTF-8 字符边界防乱码安全截断`
          )
          combinedContent = safeTruncateUtf8Bytes(combinedContent, maxBytes)
        }
      }

      // 提取 Omni 元数据与 Magika 分类
      const omniMetadata = anydocResult?.metadata || {}
      if (!magikaCategory) {
        magikaCategory = resolveOmniMagikaCategory(anydocResult)
      }

      contentResult = {
        content: combinedContent,
        metadata: {
          ...(existingBasicData.metadata || {}),
          ...(initialMetadata || {}),
          ...omniMetadata
        }
      }
      if (anydocResult?.perception) {
        const p = anydocResult.perception
        // 复用单一事实源清理从历史快照继承的感知分析产物，防止重新分析时旧标签回流
        stripAnalysisFieldsInPlace(contentResult.metadata)
        if (p.binary_info) contentResult.metadata.binary_info = p.binary_info
        if (p.author) contentResult.metadata.author = p.author
        // 敏感内容字段仅在 perception_nsfw 启用时落库：插件关闭时下游既不检测也不沿用旧结论，
        // 否则「关插件」会退化成「继续沿用历史误标结论」。未完备留空时同样主动清除旧 content_rating。
        if (capabilities.nsfwEffectivelyEnabled) {
          if (p.content_rating) {
            contentResult.metadata.content_rating = p.content_rating
          } else {
            delete contentResult.metadata.content_rating
          }
          if (Array.isArray(p.nsfw_tags)) contentResult.metadata.nsfw_tags = p.nsfw_tags
          if (Array.isArray(p.nsfw_text_tags))
            contentResult.metadata.nsfw_text_tags = p.nsfw_text_tags
          if (p.nsfw_perception) contentResult.metadata.nsfw_perception = p.nsfw_perception
          if (Array.isArray(p.sensitive_types))
            contentResult.metadata.sensitive_types = p.sensitive_types
          if (p.security_level) contentResult.metadata.security_level = p.security_level
          if (p.nsfw_completeness !== undefined) {
            contentResult.metadata.nsfw_completeness = p.nsfw_completeness
          }
        } else {
          delete contentResult.metadata.content_rating
          delete contentResult.metadata.nsfw_tags
          delete contentResult.metadata.nsfw_text_tags
          delete contentResult.metadata.nsfw_perception
          delete contentResult.metadata.sensitive_types
          contentResult.metadata.nsfw_completeness = 'disabled'
        }
        if (p.has_audio_stream !== undefined) {
          contentResult.metadata.has_audio_stream = p.has_audio_stream
        }
        if (p.audio_total_duration_sec !== undefined) {
          contentResult.metadata.audio_total_duration_sec = p.audio_total_duration_sec
        }
        if (p.audio_analyzed_duration_sec !== undefined) {
          contentResult.metadata.audio_analyzed_duration_sec = p.audio_analyzed_duration_sec
        }
        if (p.audio_truncated !== undefined) {
          contentResult.metadata.audio_truncated = p.audio_truncated
        }
        if (p.face_perception) contentResult.metadata.face_perception = p.face_perception
        if (p.winning_hypothesis) contentResult.metadata.winning_hypothesis = p.winning_hypothesis
        if (p.smart_name) contentResult.metadata.smart_name = p.smart_name
        if (p.video_analysis_duration_sec !== undefined) {
          contentResult.metadata.video_analysis_duration_sec = p.video_analysis_duration_sec
        }
        if (p.video_truncated !== undefined) {
          contentResult.metadata.video_truncated = p.video_truncated
        }
      }

      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[FileProcessor] 阶段2内容与元数据提取完成: file=${item.name} combinedContentLen=${combinedContent.length} (metadataKeys=${Object.keys(contentResult.metadata || {}).length})`
      )

      // Omni 原生代表帧封面直出 (Ticket 05)：当存在 cover_webp_base64 时，直接原子落盘至全局 CAS 目录并作为权威封面
      if (anydocResult?.perception?.cover_webp_base64 && fileFingerprint) {
        try {
          const webpPath = await thumbnailService.ensureThumbnailPathForFingerprint(fileFingerprint)
          const buf = Buffer.from(anydocResult.perception.cover_webp_base64, 'base64')
          await fs.promises.writeFile(webpPath, buf)
          thumbnailRelativePath = webpPath
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[FileProcessor] Omni 原生代表帧封面已落盘至全局 CAS: ${thumbnailRelativePath}`
          )
        } catch (err) {
          logger.warn(LogCategory.ANALYSIS_QUEUE, '[FileProcessor] Omni 代表帧封面落盘失败:', err)
        }
      }

      // 处理缩略图路径 (若无 Omni 直出封面则走兜底)
      if (!thumbnailRelativePath) {
        if (thumbPath) {
          thumbnailRelativePath = thumbPath
        } else if (
          generatedThumbnailOutPath &&
          fs.existsSync(generatedThumbnailOutPath) &&
          rootWorkspaceDir
        ) {
          thumbnailRelativePath = path.relative(rootWorkspaceDir.path, generatedThumbnailOutPath)
        }
      }

      // 封面降级：当无 markitdownserver 封面时正确降级为 anydoc 最大图片（根据 width * height 选出尺寸最大者）
      if (!thumbnailRelativePath && rootWorkspaceDir) {
        let anydocCover: AnydocAsset | null = null
        if (anydocResult?.assets && anydocResult.assets.length > 0) {
          let maxArea = -1
          for (const asset of anydocResult.assets) {
            const width = asset.width ?? 0
            const height = asset.height ?? 0
            const area = width * height
            if (area > maxArea) {
              maxArea = area
              anydocCover = asset
            }
          }
        }

        if (anydocCover) {
          let absoluteCoverPath = anydocCover.path
          if (!path.isAbsolute(absoluteCoverPath)) {
            const resolvedPath = path.resolve(path.dirname(filePath), anydocCover.path)
            if (fs.existsSync(resolvedPath)) {
              absoluteCoverPath = resolvedPath
            } else {
              absoluteCoverPath = path.resolve(rootWorkspaceDir.path, anydocCover.path)
            }
          }
          thumbnailRelativePath = path.relative(rootWorkspaceDir.path, absoluteCoverPath)
        }
      }

      timer.end('markitdownServerExtraction')
      // 记录标准 contentExtraction 阶段耗时 (取 Omni 并行最大耗时或实际耗时)
      timer.record('contentExtraction', markitdownBenchmark.totalMs || anydocDurationMs)

      const stats = currentStats || fs.statSync(filePath)

      const effectiveMimeType = magikaCategory?.mime_type || getMimeType(enhancedFileType)

      // 运行 CPU 阶段预计算特征流水线 (PreflightFeaturePipeline, ADR 0030)
      // 异步版先批量回源受控候选，避免同步算子查不到未落镜像的词而铸出 `_ext.*`
      const preflightContext = await executeProPreflightAsync(
        {
          filePath,
          fileName: item.name,
          fileSize: stats.size,
          fileCategory: enhancedFileType,
          mimeType: effectiveMimeType,
          contentPreview: contentResult.content ? contentResult.content.slice(0, 1000) : undefined,
          metadata: contentResult.metadata,
          stats,
          omniPerception: anydocResult?.perception,
          // perception_nsfw 未启用时，预检必须整段跳过敏感内容判定（含 AC 字典树文本兜底）
          nsfwPerceptionEnabled: capabilities.nsfwEffectivelyEnabled
        },
        { signal }
      )

      // 优先采用 Omni 原生多模态感知 / 级联仲裁给出的建议智能命名与内容描述 (Issue #631)
      const omniSmartName =
        anydocResult?.perception?.smart_name || preflightContext.flattenedMetadata?.smart_name
      const omniDescription =
        anydocResult?.perception?.content_description ||
        preflightContext.flattenedMetadata?.one_sentence_desc ||
        preflightContext.flattenedMetadata?.description
      // CPU 阶段核心名是否来自 Omni 5W SlotEngine 造句：
      // - 命中 → smart_name_source='machine'
      // - 未命中（enhancedSmartName 仅为清洗后的原始文件名）→ NULL（占位/原名，无核心名来源）
      // quick_name/full 模式下，后续 AI 阶段会以 'ai' 覆盖此值；simple 模式下此即终态。
      const cpuNameIsMachine = !!(omniSmartName && omniSmartName.trim().length > 0)
      if (omniSmartName && omniSmartName.trim().length > 0) {
        enhancedSmartName = omniSmartName.trim()
      }

      // 平铺注入 metadata（更新 contentResult.metadata 与 fileInfo.metadata，供后续所有模式使用）
      contentResult.metadata = preflightContext.flattenedMetadata
      if (anydocResult?.perception?.binary_info && !contentResult.metadata.binary_info) {
        contentResult.metadata.binary_info = anydocResult.perception.binary_info
      }
      if (anydocResult?.perception?.author && !contentResult.metadata.author) {
        contentResult.metadata.author = anydocResult.perception.author
      }
      if (anydocResult?.perception?.video_analysis_duration_sec !== undefined) {
        contentResult.metadata.video_analysis_duration_sec =
          anydocResult.perception.video_analysis_duration_sec
      }
      if (anydocResult?.perception?.video_truncated !== undefined) {
        contentResult.metadata.video_truncated = anydocResult.perception.video_truncated
      }
      if (anydocResult?.perception?.has_audio_stream !== undefined) {
        contentResult.metadata.has_audio_stream = anydocResult.perception.has_audio_stream
      }
      if (anydocResult?.perception?.audio_truncated !== undefined) {
        contentResult.metadata.audio_truncated = anydocResult.perception.audio_truncated
      }
      if (!capabilities.nsfwEffectivelyEnabled) {
        delete contentResult.metadata.content_rating
        delete contentResult.metadata.nsfw_tags
        delete contentResult.metadata.nsfw_text_tags
        delete contentResult.metadata.nsfw_perception
        delete contentResult.metadata.sensitive_types
        contentResult.metadata.nsfw_completeness = 'disabled'
      } else if (anydocResult?.perception?.nsfw_completeness !== undefined) {
        contentResult.metadata.nsfw_completeness = anydocResult.perception.nsfw_completeness
      }

      if (!fileFingerprint || fileFingerprint.startsWith('temp_')) {
        fileFingerprint = await calculateFileFingerprint(filePath)
      }

      // Ticket 04: Omni 内部就地持久化状态机三态判定与落库 (委托给 persistOmniVectors)
      const vectorSaved = anydocResult?.perception?.vector_saved
      const denseEmbedding =
        (contentResult.metadata?.embedding_dense as number[] | undefined) ||
        (contentResult.metadata?.embeddingDense as number[] | undefined) ||
        anydocResult?.perception?.embedding_dense
      const videoChunks = anydocResult?.perception?.video_chunks
      // 主向量编码器出处：仅取 perceive 响应原值，缺失即由 persistOmniVectors 跳过回传并 warn
      const denseEmbeddingEncoderId = anydocResult?.perception?.embedding_encoder_id
      // 生效采样间隔必须取引擎回传值（抽帧间隔已不由用户配置）；缺失时退回 1.0
      const effectiveInterval = anydocResult?.perception?.video_sampling_interval_seconds ?? 1.0

      const hasTextBody = Boolean(
        (typeof contentResult.content === 'string' && contentResult.content.trim().length > 0) ||
        (typeof (contentResult as any).ocr === 'string' &&
          (contentResult as any).ocr.trim().length > 0) ||
        (typeof (contentResult as any).asr === 'string' &&
          (contentResult as any).asr.trim().length > 0) ||
        anydocResult?.perception?.text_tags?.length
      )

      await persistOmniVectors({
        vectorSaved,
        fileFingerprint,
        denseEmbedding,
        denseEmbeddingEncoderId,
        hasTextBody,
        videoChunks,
        databaseService,
        samplingIntervalSeconds: effectiveInterval,
        skipVideoChunkMetaInsert: seg0ChunksReplaced
      })

      // ADR-0054：本地 SQLite 零向量原则，写入 zvec 后立即从 metadata 剥离向量字段，杜绝污染 file_contents.exif
      if (contentResult.metadata && typeof contentResult.metadata === 'object') {
        delete (contentResult.metadata as Record<string, any>).embedding_dense
        delete (contentResult.metadata as Record<string, any>).embeddingDense
        delete (contentResult.metadata as Record<string, any>).embedding_wemm
        delete (contentResult.metadata as Record<string, any>).embeddingWemm
      }

      const fileInfo: FileInfoInput = {
        path: filePath,
        name: enhancedSmartName,
        type: enhancedFileType,
        size:
          contentResult.metadata?.fileSize !== undefined && contentResult.metadata?.fileSize > 0
            ? contentResult.metadata.fileSize
            : item.size || 0,
        content: contentResult.content,
        metadata: contentResult.metadata
      }

      logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 并行提取阶段处理完成: ${item.name}`, {
        hasContent: !!contentResult.content && contentResult.content.length > 0,
        contentLength: contentResult.content?.length || 0,
        fileSize: fileInfo.size,
        mimeType: contentResult.metadata?.mimeType
      })

      const resolvedAuthor =
        anydocResult?.perception?.author || contentResult.metadata?.author || null

      // 无论文件是否已存在，都使用 UPSERT 写入/更新 Magika 分类（category）、作者（author）及 description（来自多模态感知兜底）：
      // - simple 模式下 magikaCategory 来自本地 Magika CLI
      // - document/full 模式下 magikaCategory 来自 MarkitdownServer 的 serverResult.magika（或本地兜底）
      // 否则并行 CPU 阶段提前返回时，从 Server 获取的 magika 数据将无法落库，
      // 导致文件属性面板元数据 Tab 的 Magika 字段缺失
      db.prepare(
        `
        INSERT INTO files (file_fingerprint, smart_name, smart_name_source, size, extension, file_group, author, description, created_at, modified_at, accessed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET
          file_group = excluded.file_group,
          smart_name = COALESCE(excluded.smart_name, files.smart_name),
          smart_name_source = CASE WHEN excluded.smart_name IS NOT NULL THEN excluded.smart_name_source ELSE files.smart_name_source END,
          author = COALESCE(excluded.author, files.author),
          description = COALESCE(excluded.description, files.description)
        `
      ).run(
        fileFingerprint,
        fileInfo.name,
        cpuNameIsMachine ? 'machine' : null,
        stats.size,
        normalizeFileExtension(enhancedFileType),
        JSON.stringify(magikaCategory || { mime_type: getMimeType(enhancedFileType) }),
        resolvedAuthor,
        omniDescription || null,
        new Date(stats.birthtime).toISOString(),
        new Date(stats.mtime).toISOString(),
        new Date(stats.atime).toISOString()
      )

      // 实时保存 CPU 提取完成阶段状态：写入内容、元数据、歌词及阶段状态。
      // 取「当前模式目标阶段」与「已有阶段」的较大值，避免模式切换导致阶段回退
      // （例如 quick_name -> simple 时实际 CPU 提取已完成，不能把阶段回写成 1）。
      const cpuCompletionStage = resolveAchievedStage(getCpuTargetStage(analysisMode), initialStage)
      const detectedOcrText =
        anydocResult?.ocrText ||
        (canSkipContentExtraction && isImage ? existingBasicData.ocr : undefined) ||
        (isImage && contentResult.content ? contentResult.content : undefined)
      const detectedAudioTranscript =
        anydocResult?.audioTranscript ||
        (canSkipContentExtraction && isAudioOrVideo ? existingBasicData.asr : undefined)
      let activeLrc: string | null = null
      try {
        const metadataLyrics =
          anydocResult?.lrc ||
          anydocResult?.perception?.lrc ||
          anydocResult?.metadata?.lrc ||
          anydocResult?.metadata?.audio?.lrc ||
          getFallbackLyrics(fileInfo.metadata)
        // 遵循设计规范：file_contents.lrc 字段仅保存从音频元数据（ID3/FLAC）提取的真实歌词/字幕，
        // 严禁再混入 OCR 文本或音频转录文本（它们已作为一级公民存入 content 字段）
        const finalLrc = metadataLyrics ?? null
        activeLrc = finalLrc

        // file_contents.exif 严禁写入任何 AI / Omni 分析产物（只保留 exiftool / 文件原生元数据）；
        // Stage 2 感知与分析状态统一整块覆写到 file_contents.meta.perception（无损保留 meta 其余字段）
        const pureExifMetadata = sanitizePureFileExif(contentResult.metadata) || {}
        const perceptionSnapshot = extractPerceptionSnapshot(contentResult.metadata)
        const existingMetaRow = db
          .prepare('SELECT meta FROM file_contents WHERE file_fingerprint = ?')
          .get(fileFingerprint) as { meta?: string } | undefined
        const nextContentMeta = mergePerceptionIntoContentMeta(
          existingMetaRow?.meta,
          perceptionSnapshot,
          true
        )

        db.prepare(
          `
          INSERT INTO file_contents (file_fingerprint, content, exif, lrc, ocr, asr, meta)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(file_fingerprint) DO UPDATE SET
            content = COALESCE(excluded.content, content),
            exif = CASE
              WHEN exif IS NULL OR exif = '{}' OR exif = '' THEN excluded.exif
              ELSE COALESCE(excluded.exif, exif)
            END,
            lrc = COALESCE(excluded.lrc, lrc),
            ocr = COALESCE(excluded.ocr, ocr),
            asr = COALESCE(excluded.asr, asr),
            meta = excluded.meta
          `
        ).run(
          fileFingerprint,
          compressText(contentResult.content ?? null),
          compressJson(pureExifMetadata),
          compressText(finalLrc),
          compressText(detectedOcrText ?? null),
          compressText(detectedAudioTranscript ?? null),
          nextContentMeta
        )

        // Issue 03 Step 2：冷正文同事务投影（此处持有 CPU 提取阶段全部明文，零 BLOB 反读）
        new FtsProjectionService(db).syncBodyFtsByFingerprint(fileFingerprint, {
          content: contentResult.content ?? '',
          lrc: finalLrc ?? '',
          ocr: detectedOcrText ?? '',
          asr: detectedAudioTranscript ?? ''
        })

        await databaseService.updateAnalysisStage(fileFingerprint, cpuCompletionStage)
      } catch (dbError) {
        logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 实时写入阶段状态失败:', dbError)
      }

      // ========== Stage 2 事实/融合/视觉标签即时落库（full / quick_name 专属） ==========
      // 背景（2026-10-14 定性）：CPU 阶段结束时 Omni 感知的 fact_tags / fused_tags / visual_tags
      // 已全部就绪（预检管线日志可证），但 full / quick_name 模式的标签落库点历史上只存在于
      // **AI 阶段之后**（executeProTagReconciliation 在 processLocalAnalysis 成功返回后调用）。
      // 一旦 AI 阶段超时失败并被 Tier 1 静默降级（如超大 PDF 推理超时），
      // 该落库点被整段跳过，导致：
      //   - file_tag_relations 全表为空（标签在内存里算完即丢弃，日志有、面板无）；
      //   - workspace_files.is_analyzed 保持 0，属性面板按 is_analyzed 门控连「无标签」提示都不渲染。
      // simple 模式在单阶段（phase === 'all'）下会走到本函数后半段落库，但在双阶段（phase === 'cpu'）
      // 下会在下方提前返回并直接进入 completeAsCpuOnly，因此 phase === 'cpu' 时也必须在此落库，
      // 否则 simple 模式产出的标签会在内存算完即丢弃。
      // GPU 阶段的裁决器会以「补捞已存在关联 + 无损合并」方式叠加 AI 标签，不会覆盖本批事实。
      if (
        shouldPersistStage2TagsBeforePhaseReturn(phase, analysisMode, Boolean(preflightContext))
      ) {
        try {
          // Fix-14 / ADR-0074：通过 preResolveAndReconcileTags 统一收口回源与落库，强制包含 authors / fileGroup / keywords。
          const stage2FileGroup =
            typeof magikaCategory === 'string'
              ? magikaCategory
              : magikaCategory?.group || magikaCategory?.label || undefined
          const stage2Authors =
            (resolvedAuthor ? [resolvedAuthor] : undefined) ||
            anydocResult?.metadata?.authors ||
            anydocResult?.metadata?.document?.authors
          await preResolveAndReconcileTags(
            {
              db,
              fileFingerprint,
              filePath,
              onRetagCompleted: createRetagCompletedHandler(filePath, fileFingerprint),
              retagTransport: (payload, timeoutMs, signal) =>
                omniClient.tagText(payload, timeoutMs, signal),
              mediaKind: resolveRetagMediaKind(magikaCategory),
              clearTagGroups: ['fact', 'fused', 'visual'],
              abortSignal: signal,
              forceReanalyze: item.forceReanalyze === true,
              preflightContext,
              dimResult: null,
              authors: stage2Authors,
              language,
              fileGroup: stage2FileGroup,
              extension: path.extname(filePath).replace(/^\./, '').toLowerCase(),
              resolveControlledCode: (lemma: string) =>
                databaseService.findTagCodeByLemma(lemma)?.tagCode
            },
            executeProTagReconciliation,
            {
              keywords: [
                ...((contentResult.metadata?.keywords as string[] | undefined) || []),
                ...((contentResult.metadata as any)?.key_bert_keywords || [])
              ]
            }
          )
        } catch (stage2SaveError) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[分析队列] Stage 2 标签即时落库失败（不阻断后续阶段）:',
            stage2SaveError
          )
        }
      }

      if (phase === 'cpu') {
        // 登记 CPU 阶段耗时，供后续 GPU 阶段的 AI 超时按「单文件总预算 − 已用」收紧
        cpuPhaseElapsedMs.set(item.id, timer.getTotalDuration())
        try {
          const cpuTimerStats = await this.collectAnalysisStats(timer, effectiveParams.analysisMode)
          const cpuStatsWithBenchmark = applyMarkitdownBenchmark(
            cpuTimerStats,
            markitdownBenchmark,
            stage1Benchmark
          )
          cpuStatsWithBenchmark.analysis_stage = cpuCompletionStage
          if (cpuStatsWithBenchmark.performance?.fresh && markitdownBenchmark) {
            cpuStatsWithBenchmark.performance.fresh.contentExtractionBreakdown = markitdownBenchmark
          }
          if (cpuStatsWithBenchmark.performance?.fresh && stage1Benchmark) {
            cpuStatsWithBenchmark.performance.fresh.stage1Breakdown = stage1Benchmark
          }
          const hadOcrText = Boolean((anydocResult as any)?.ocrText)
          const hadAsrText = Boolean((anydocResult as any)?.audioTranscript)
          ;(cpuStatsWithBenchmark as any).analysisMode = effectiveParams.analysisMode
          ;(cpuStatsWithBenchmark as any).appliedCapabilities = buildAppliedCapabilities({
            ocrModelSize: effectiveParams.ocrModelSize,
            asrEffectivelyEnabled: capabilities.asrEffectivelyEnabled,
            enableOfficeCover: effectiveParams.enableOfficeCover,
            analysisStage: cpuCompletionStage,
            isImage,
            isVideo,
            videoVisualAnalysisEnabled: capabilities.videoVisualAnalysisEnabled,
            nsfwEffectivelyEnabled: capabilities.nsfwEffectivelyEnabled
          })
          ;(cpuStatsWithBenchmark as any).attempted_empty = {
            fileFingerprint,
            ocrModelSize: effectiveParams.ocrModelSize,
            asrDurationSec: isVideo
              ? effectiveParams.videoAsrDurationSec
              : effectiveParams.audioAnalysisDurationSec,
            ocrEmpty: effectiveParams.enableImageOcr && !hadOcrText,
            asrEmpty: capabilities.asrEffectivelyEnabled && !hadAsrText
          }

          // 确保 workspace_files 记录存在并绑定最新指纹
          const dirPath = path.dirname(filePath)
          const directoryId = await databaseService.addDirectory(dirPath, currentWorkspaceId)
          db.prepare(
            `
            INSERT INTO workspace_files (
              file_fingerprint, workspace_id, directory_id, path, name,
              created_at, modified_at, accessed_at, is_analyzed,
              file_size, mtime_ms, is_ignored
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace_id, path) DO UPDATE SET
              file_fingerprint = excluded.file_fingerprint,
              modified_at = excluded.modified_at,
              accessed_at = ?,
              file_size = CASE WHEN excluded.file_size = 0 THEN workspace_files.file_size ELSE excluded.file_size END,
              mtime_ms = CASE WHEN excluded.mtime_ms = 0 THEN workspace_files.mtime_ms ELSE excluded.mtime_ms END
            `
          ).run(
            fileFingerprint,
            currentWorkspaceId,
            directoryId,
            filePath,
            path.basename(filePath),
            new Date(stats.birthtime).toISOString(),
            new Date(stats.mtime).toISOString(),
            new Date(stats.atime).toISOString(),
            0,
            stats?.size ?? 0,
            Math.trunc(stats?.mtimeMs ?? Date.now()),
            shouldIgnoreFile(filePath, path.basename(filePath), this.getCachedIgnoreRules())
              ? 1
              : 0,
            new Date().toISOString()
          )

          const wsFileRow = db
            .prepare(`SELECT id FROM workspace_files WHERE workspace_id = ? AND path = ?`)
            .get(currentWorkspaceId, filePath) as { id?: number } | undefined
          if (wsFileRow?.id) {
            await databaseService.updateFileAnalysisResult(String(wsFileRow.id), {
              contentHash: fileFingerprint,
              analysisStats: cpuStatsWithBenchmark,
              thumbnailPath: thumbnailRelativePath || undefined
            })
          }
        } catch (saveCpuError) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[分析队列] 实时保存 CPU 阶段耗时失败:',
            saveCpuError
          )
        }
        // 关键防护：仅在任务未被完成时置为 pending 等待 GPU；
        // 若 GPU 消费者已完成本任务（或已在分析中），严禁覆盖已完成状态引发重析死循环
        if (item.status !== 'completed') {
          this.updateItemStatus(item.id, 'pending', 50, undefined, {
            analysisStage: cpuCompletionStage
          })
        }
        return { outcome: 'proceed', fingerprint: fileFingerprint, cpuSkipped }
      }

      if (!fileInfo.content || fileInfo.content.length === 0) {
        try {
          const dbFile = await databaseService.getFileByPath(filePath)
          if (dbFile && dbFile.content) {
            fileInfo.content = dbFile.content
            if (fileInfo.content) {
              logger.debug(
                LogCategory.ANALYSIS_QUEUE,
                `[分析队列] 从数据库回捞内容成功: ${item.name}, 长度: ${fileInfo.content.length}`
              )
            }
          }
        } catch (dbError) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 从数据库回捞内容失败: ${item.name}`,
            dbError
          )
        }
      }

      // ========== 简单分类模式 (simple/document)：跳过AI分析，完成内容/元数据/Magika标签提取在 Stage 1/2 结束 ==========
      if (analysisMode !== 'full' && analysisMode !== 'quick_name') {
        // 简单分类模式：跳过AI分析，仅保留内容/元数据/Magika标签，并补充 Omni 级联仲裁的内容摘要描述
        const processResult = {
          content: contentResult.content,
          metadata: contentResult.metadata,
          author: resolvedAuthor || undefined,
          description: omniDescription || undefined,
          qualityScore: null,
          qualityConfidence: null,
          multimodalContent: undefined,
          lrc: activeLrc || undefined,
          qualityReasoning: undefined,
          qualityCriteria: undefined
        }

        // 简单分类模式的完成阶段是 stage 2（CPU 内容提取完成），
        // 而非 stage 1（stage 1 只是基础身份/元数据提取，正文尚未提取完）。
        const simpleFinalStage = resolveAchievedStage(getCpuTargetStage(analysisMode), initialStage)

        this.updateItemStatus(item.id, 'analyzing', 80, undefined, {
          analysisStage: simpleFinalStage
        })

        const { workspaceFile } = await saveLocalAnalysisResult(
          item,
          fileFingerprint,
          processResult,
          magikaCategory,
          enhancedSmartName,
          enhancedFileType,
          thumbnailRelativePath || undefined,
          currentWorkspaceId,
          timer,
          this.collectAnalysisStats.bind(this),
          true,
          undefined,
          undefined,
          markitdownBenchmark,
          simpleFinalStage,
          undefined,
          stage1Benchmark,
          // simple（标准分析）模式核心名来自 Omni 5W 造句 → 'machine'；未命中（仅清洗原名）→ null。
          // 本分支不套用目录命名模板，模板来源为 null。
          cpuNameIsMachine ? 'machine' : null,
          null
        )

        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[基础分析] 保存 category: ${JSON.stringify(magikaCategory).slice(0, 200)}`
        )

        // 运行找补裁决器单点持久化：全量注入物理事实（来源、状态、安全、水印、作者、分类、扩展名等）
        // Fix-14 / ADR-0074：通过 preResolveAndReconcileTags 统一收口回源与落库，强制包含 authors / fileGroup / keywords。
        await preResolveAndReconcileTags(
          {
            db,
            fileFingerprint,
            filePath,
            onRetagCompleted: createRetagCompletedHandler(filePath, fileFingerprint),
            retagTransport: (payload, timeoutMs, signal) =>
              omniClient.tagText(payload, timeoutMs, signal),
            mediaKind: resolveRetagMediaKind(magikaGroup),
            clearTagGroups: ['fact', 'fused', 'visual'],
            abortSignal: signal,
            forceReanalyze: item.forceReanalyze === true,
            preflightContext,
            dimResult: null,
            authors:
              (resolvedAuthor ? [resolvedAuthor] : undefined) ||
              anydocResult?.metadata?.authors ||
              anydocResult?.metadata?.document?.authors,
            language,
            fileGroup: magikaGroup,
            extension: effectiveExt,
            resolveControlledCode: (lemma: string) =>
              databaseService.findTagCodeByLemma(lemma)?.tagCode
          },
          executeProTagReconciliation,
          {
            keywords: [
              ...((contentResult.metadata?.keywords as string[] | undefined) || []),
              ...((contentResult.metadata as any)?.key_bert_keywords || [])
            ]
          }
        )

        queueFtsSync(fileFingerprint)

        // 工单 05 终态 B（simple 模式）：标签落库 + FTS 同步后固化 canonical 语义文本/向量
        await solidifyCanonicalForTerminal('simple', fileFingerprint)

        // 最终统计收集（串行 simple 分支同样落盘 appliedCapabilities 与 attempted_empty，防降级重扫死循环）
        const analysisStats = await this.collectAnalysisStats(timer, effectiveParams.analysisMode)
        const analysisStatsWithBenchmark = applyMarkitdownBenchmark(
          analysisStats,
          markitdownBenchmark
        )
        const hadOcrTextSimple = Boolean((anydocResult as any)?.ocrText)
        const hadAsrTextSimple = Boolean((anydocResult as any)?.audioTranscript)
        ;(analysisStatsWithBenchmark as any).analysisMode = effectiveParams.analysisMode
        ;(analysisStatsWithBenchmark as any).appliedCapabilities = buildAppliedCapabilities({
          ocrModelSize: effectiveParams.ocrModelSize,
          asrEffectivelyEnabled: capabilities.asrEffectivelyEnabled,
          enableOfficeCover: effectiveParams.enableOfficeCover,
          analysisStage: cpuCompletionStage,
          isImage,
          isVideo,
          videoVisualAnalysisEnabled: capabilities.videoVisualAnalysisEnabled,
          nsfwEffectivelyEnabled: capabilities.nsfwEffectivelyEnabled
        })
        ;(analysisStatsWithBenchmark as any).attempted_empty = {
          fileFingerprint,
          ocrModelSize: effectiveParams.ocrModelSize,
          asrDurationSec: isVideo
            ? effectiveParams.videoAsrDurationSec
            : effectiveParams.audioAnalysisDurationSec,
          ocrEmpty: effectiveParams.enableImageOcr && !hadOcrTextSimple,
          asrEmpty: capabilities.asrEffectivelyEnabled && !hadAsrTextSimple
        }
        await databaseService.updateFileAnalysisResult(workspaceFile.id, {
          analysisStats: analysisStatsWithBenchmark,
          syncStatus: 4
        })

        timer.printSummary()
        this.updateItemStatus(item.id, 'completed', 100, undefined, {
          analysisStats,
          analysisStage: cpuCompletionStage
        })
        return
      }

      // ========== 目录上下文获取（CPU 阶段已结束，AI 阶段尚未开始） ==========
      // 位置约束（架构约定，勿移入 CPU 阶段）：
      //   - 必须在 stage2 内容提取完成之后：CPU 阶段不依赖任何目录级语义
      //   - 必须在 AI 阶段（stage3/4）推理之前：维度分析与智能命名需要目录上下文作为输入
      // 本处覆盖串行流水线（phase === 'all'）路径；并行流水线由 phase === 'gpu' 分支自行获取。
      // 执行到此必然是 quick_name / full 模式（simple 模式已在上方 return，不执行 AI 阶段）。
      try {
        const parentDir = path.dirname(filePath)
        directoryContext = await this.resolveEffectiveDirectoryContextForInference(parentDir)
        if (directoryContext) {
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[目录上下文] 预获取目录上下文成功: ${parentDir}`
          )
        } else {
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[目录上下文] 目录上下文暂不可用（将跳过目录维度增强）: ${parentDir}`
          )
        }
      } catch (dirCtxError) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[目录上下文] 预获取目录上下文失败（不影响文件分析）: ${filePath}`,
          dirCtxError
        )
      }

      // ========== AI 分析（full 完整模式 / quick_name 快速命名模式） ==========
      let processResult: any
      let dimResult: any

      if (analysisMode === 'quick_name') {
        const quickRes = await processQuickNameAnalysis(
          item,
          fileFingerprint,
          fileInfo,
          thumbnailRelativePath || undefined,
          rootWorkspaceDir.path,
          timer,
          deps,
          {
            language,
            directoryContext,
            magikaCategory,
            isSpeedy,
            initialStage,
            forceReanalyze: item.forceReanalyze === true,
            lrc: activeLrc
          },
          this.updateItemStatus.bind(this)
        ).catch(err => {
          // Fix-07：推理阶段边界打 errorPhase 标记，外层 catch 依结构化分类判定降级
          throw tagErrorPhase(err, 'inference')
        })
        processResult = quickRes.processResult
        dimResult = quickRes.dimResult
      } else {
        const fullRes = await processLocalAnalysis(
          item,
          fileFingerprint,
          fileInfo,
          thumbnailRelativePath || undefined,
          rootWorkspaceDir.path,
          timer,
          deps,
          {
            language,
            directoryContext,
            magikaCategory,
            isSpeedy,
            initialStage,
            forceReanalyze: item.forceReanalyze === true,
            lrc: activeLrc,
            // [SLICE-04] 透传工作区锁定的视频参数，AI 阶段超时预算与 CPU 阶段同源
            videoParams: {
              videoFrameQuotaMax: effectiveParams.videoFrameQuotaMax,
              videoSoftTokenBudget: effectiveParams.videoSoftTokenBudget,
              videoAsrDurationSec: effectiveParams.videoAsrDurationSec
            }
          },
          this.updateItemStatus.bind(this)
        ).catch(err => {
          // Fix-07：推理阶段边界打 errorPhase 标记，外层 catch 依结构化分类判定降级
          throw tagErrorPhase(err, 'inference')
        })
        processResult = fullRes.processResult
        dimResult = fullRes.dimResult
      }

      // 解析最终落库的 description（单一事实源，见 resolve-file-description.ts）：
      // AI 直读了画面（多模态模型 + 图片）或处理的是非图片文件时，其产出覆盖 CPU 阶段
      // Omni 写下的 5W 造句描述（契约 §5.4）；
      // 图片 + 非多模态模型时 AI 看不到画面，其 description 只是「信息不足」这类无依据推测，
      // 必须让位 Omni 的视觉描述，否则会顶掉真实画面描述。
      processResult.description =
        resolveFileDescription({
          aiDescription: dimResult?.description,
          aiLacksVisualGrounding: dimResult?.lacksVisualGrounding,
          omniDescription
        }) ?? undefined

      if (!processResult.author && resolvedAuthor) {
        processResult.author = resolvedAuthor
      }

      this.updateItemStatus(item.id, 'analyzing', 98)

      // AI 智能名占位符模板回吐防护（与 GPU 复用分支同口径，缺陷实证 2026-10-20：
      // 端侧模型把提示词「【形态】主体」模板逐字回吐成"[形态]主体(n)"）。
      // 命中 cleanSmartName 失败检测（[领域]/【形态】/主体(n) 等）即视为 AI 未产出
      // 可用核心名，回落机器命名或原文件名，核心名来源同步降级。
      const originalStemNameMain = path.basename(filePath, path.extname(filePath))
      const aiSmartNameCleanedMain = dimResult?.smartName
        ? cleanSmartName(dimResult.smartName, path.basename(filePath))
            .replace(/\.[a-zA-Z0-9]{1,10}$/i, '')
            .trim()
        : ''
      const hasUsableAiSmartNameMain =
        Boolean(aiSmartNameCleanedMain) && aiSmartNameCleanedMain !== originalStemNameMain
      const hasSubstantiveMain = hasSubstantiveContent(fileInfo.content)
      const isCopiedMain = isSmartNameCopied(aiSmartNameCleanedMain, originalStemNameMain)
      const hasValid5WMain = Boolean(enhancedSmartName) && cpuNameIsMachine

      let finalTargetSmartName = ''
      let finalTargetSmartNameSource: SmartNameSource | null = null

      if (!isCopiedMain && hasUsableAiSmartNameMain) {
        finalTargetSmartName = aiSmartNameCleanedMain
        finalTargetSmartNameSource = 'ai'
      } else if (hasSubstantiveMain && hasValid5WMain) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          '[智能命名仲裁] 主流程大模型偷懒照抄原名，回落采纳 CPU 5W 机械名',
          {
            aiSmartNameCleanedMain,
            originalStemNameMain,
            fallback5W: enhancedSmartName
          }
        )
        finalTargetSmartName = enhancedSmartName
        finalTargetSmartNameSource = 'machine'
      } else if (aiSmartNameCleanedMain) {
        // 兜底 1: 正文不足但 AI 给出了规范化包装（若照抄原名则来源为 null）
        finalTargetSmartName = aiSmartNameCleanedMain
        finalTargetSmartNameSource = isCopiedMain ? null : 'ai'
      } else if (hasValid5WMain) {
        // 兜底 2: 无可用 AI 产出，回落 CPU 5W 机械名
        finalTargetSmartName = enhancedSmartName
        finalTargetSmartNameSource = 'machine'
      } else {
        // 兜底 3: 全无，保留原文件名
        finalTargetSmartName = originalStemNameMain
        finalTargetSmartNameSource = null
      }

      // 持久化 raw_smart_name（无扩展名的核心智能名），与并行 GPU 分支保持同口径
      const serialCoreSmartName = finalTargetSmartName || originalStemNameMain
      ;(processResult as any).rawSmartName = serialCoreSmartName

      const serialOrigExt = path.extname(filePath)
      const serialDotExt = serialOrigExt.startsWith('.')
        ? serialOrigExt
        : serialOrigExt
          ? `.${serialOrigExt}`
          : ''
      const serialFinalSmartName =
        serialDotExt && !serialCoreSmartName.toLowerCase().endsWith(serialDotExt.toLowerCase())
          ? `${serialCoreSmartName}${serialDotExt}`
          : serialCoreSmartName

      // ========== 保存本地分析结果 ==========
      const serialCompletionStage = analysisMode === 'quick_name' ? 3 : 4
      ;(processResult as any).effectiveAnalysisMode = analysisMode
      ;(processResult as any).appliedCapabilities = buildAppliedCapabilities({
        ocrModelSize: effectiveParams.ocrModelSize,
        asrEffectivelyEnabled: capabilities.asrEffectivelyEnabled,
        enableOfficeCover: effectiveParams.enableOfficeCover,
        analysisStage: serialCompletionStage,
        isImage,
        isVideo,
        videoVisualAnalysisEnabled: capabilities.videoVisualAnalysisEnabled,
        nsfwEffectivelyEnabled: capabilities.nsfwEffectivelyEnabled
      })

      const { workspaceFile } = await saveLocalAnalysisResult(
        item,
        fileFingerprint,
        processResult,
        magikaCategory,
        serialFinalSmartName,
        enhancedFileType,
        thumbnailRelativePath || undefined,
        currentWorkspaceId,
        timer,
        this.collectAnalysisStats.bind(this),
        false,
        dimResult?.groupingReason,
        dimResult?.groupingConfidence,
        markitdownBenchmark,
        serialCompletionStage,
        cpuSkipped,
        stage1Benchmark,
        finalTargetSmartNameSource,
        null
      )

      const serialRetagEpoch = bumpRetagEpoch(db, fileFingerprint)
      const validateSerialRetagEpoch = () =>
        validateRetagEpochStrict(db, fileFingerprint, serialRetagEpoch)

      // 运行找补裁决器单点持久化：将 CPU 既定事实标签（含清洗后的作者、分类、扩展名）与 AI 推理标签合并，物理事实绝对覆盖，全量无损原子入库
      // Fix-14 / ADR-0074：通过 preResolveAndReconcileTags 统一收口回源与落库，强制包含 authors / fileGroup / keywords。
      await preResolveAndReconcileTags(
        {
          db,
          fileFingerprint,
          filePath,
          onRetagCompleted: createRetagCompletedHandler(filePath, fileFingerprint),
          retagTransport: (payload, timeoutMs, signal) =>
            omniClient.tagText(payload, timeoutMs, signal),
          mediaKind: resolveRetagMediaKind(magikaGroup),
          clearTagGroups: ['fact', 'fused', 'visual', 'ai'],
          retagEpoch: serialRetagEpoch,
          validateRetagEpoch: validateSerialRetagEpoch,
          abortSignal: signal,
          forceReanalyze: item.forceReanalyze === true,
          preflightContext,
          dimResult,
          multimodalContent: processResult?.multimodalContent,
          authors:
            (resolvedAuthor ? [resolvedAuthor] : undefined) ||
            anydocResult?.metadata?.authors ||
            anydocResult?.metadata?.document?.authors,
          language,
          fileGroup: magikaGroup,
          extension: effectiveExt,
          resolveControlledCode: (lemma: string) =>
            databaseService.findTagCodeByLemma(lemma)?.tagCode
        },
        executeProTagReconciliation,
        {
          keywords: [
            ...((contentResult.metadata?.keywords as string[] | undefined) || []),
            ...((contentResult.metadata as any)?.key_bert_keywords || [])
          ]
        }
      )

      // 串行分支补齐：在标签仲裁完成后统一执行命名模板后处理渲染，与并行 GPU 分支同口径
      await this.applyEffectiveNamingTemplatePostReconciliation({
        db,
        fileFingerprint,
        filePath,
        coreSmartName: serialCoreSmartName,
        origExt: serialOrigExt,
        stats,
        processResult,
        dimResult,
        fallbackDirectoryContext: directoryContext
      })

      queueFtsSync(fileFingerprint)

      // 工单 05 终态 C（主流程）：标签落库 + FTS 同步后固化 canonical 语义文本/向量
      await solidifyCanonicalForTerminal('main_flow', fileFingerprint)

      // 从数据库捞取合并后的全量 analysisStats（包含 CPU 阶段 1/2 + GPU 阶段 3/4）推送给前端 UI
      let finalMergedStats: any = null
      try {
        const dbMergedRow = db
          .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
          .get(fileFingerprint) as { analysis_stats?: string } | undefined
        if (dbMergedRow?.analysis_stats) {
          finalMergedStats = JSON.parse(dbMergedRow.analysis_stats)
        }
      } catch (e) {
        logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 回捞合并后的 analysis_stats 失败:', e)
      }

      if (!finalMergedStats) {
        const analysisStats = await this.collectAnalysisStats(timer, effectiveParams.analysisMode)
        finalMergedStats = applyMarkitdownBenchmark(
          analysisStats,
          markitdownBenchmark,
          stage1Benchmark
        )
      }

      timer.printSummary()

      this.updateItemStatus(item.id, 'completed', 100, undefined, {
        analysisStats: finalMergedStats,
        analysisStage: 4
      })
    } catch (error: any) {
      const isAbort = error && (error.name === 'AbortError' || error.message === 'Aborted')
      if (isAbort) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] 分析任务被中止，恢复状态为 pending: ${item.name}`
        )
        this.updateItemStatus(item.id, 'pending', 0)
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
      } else {
        let errorMsg = error instanceof Error ? error.message : String(error)
        // Fix-07：结构化错误分类 —— 阶段标记由推理调用点边界（tagErrorPhase）打上，
        // 超时依据 TimeoutError/ETIMEDOUT 标记，不再匹配「元数据/提取/超时」等自然语言文案。
        // 未打标错误保守视为「非推理失败」：不给 Tier 1 静默降级，避免落库/未知异常被吞。
        const { isTimeout, allowTier1Fallback } = classifyAnalysisError(error)
        if (isTimeout) {
          errorMsg += allowTier1Fallback
            ? ` ${t('建议切换低显存需求的AI模型')}`
            : ` ${t('建议减少 PDF 分析页数或关闭 OCR 功能')}`
        }
        logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 文件分析失败: ${item.name}`, error)

        const visualDecision = classifyVisualPerceptionError(error)
        if (visualDecision) {
          const cfg = ConfigOrchestrator.getInstance()
          const { profile } = (await import('./stage-reuse-planner')).resolveTargetProfileAndDim()
          const { encoderId, resourceId } = (
            await import('../visual-tagger-coordinator')
          ).resolveActiveVisualEncoderAndResource({
            embeddingProfile: profile,
            language: cfg.getValue<string>('DEFAULT_LANGUAGE'),
            encoderIdHint: error instanceof OmniPerceptionHttpError ? error.encoderId : undefined
          })
          const fp = filePath ? databaseService.getFileFingerprintByPath(filePath) : null
          if (visualDecision.kind === 'input_rejected_422') {
            const plainErrMsg = t('图片或视频文件已损坏，无法完成画面识别')
            databaseService.recordQueueVisualFailureTx({
              queueId: item.id,
              errorMessage: plainErrMsg,
              failureCode: 'INPUT_REJECTED',
              encoderId,
              markStateNonOk: false
            })
            if (fp) {
              databaseService.recordVideoSegmentVisualFailureTx({
                fileId: fp,
                segmentIndex: 0,
                errorMessage: plainErrMsg,
                failureCode: 'INPUT_REJECTED',
                encoderId,
                markStateNonOk: false
              })
            }
            this.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
            return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
          }

          if (visualDecision.kind === 'asset_failure_500') {
            const plainErrMsg = t('AI 标签不可用')
            const { failureGeneration } = databaseService.recordQueueVisualFailureTx({
              queueId: item.id,
              errorMessage: plainErrMsg,
              failureCode: visualDecision.failureCode,
              encoderId,
              markStateNonOk: true
            })
            if (fp) {
              databaseService.recordVideoSegmentVisualFailureTx({
                fileId: fp,
                segmentIndex: 0,
                errorMessage: plainErrMsg,
                failureCode: visualDecision.failureCode,
                encoderId,
                markStateNonOk: true
              })
            }
            const breakerRes = visualTaggerCoordinator.recordAssetFailureForBreaker(
              encoderId,
              failureGeneration
            )
            if (breakerRes.newlyTripped) {
              visualTaggerCoordinator.notifyBreakerTripped(encoderId, failureGeneration)
            }
            this.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
            return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
          }

          if (visualDecision.kind === 'reconcile_409') {
            const catalogMeta = (await import('@firefly/shared')).BUILTIN_PLUGIN_CATALOG_META[
              resourceId
            ]
            const expectedFingerprint =
              catalogMeta?.visualVocabMeta?.matrixSha256 ||
              catalogMeta?.expectedSha256 ||
              resourceId
            const reconcileRes = await visualTaggerCoordinator.handleEngineNotReady409({
              resourceId,
              expectedFingerprint,
              reason: visualDecision.reason,
              localVerifyAndHealFn: async () =>
                modularResourceService.reconcileVisualVocabResource(resourceId, {
                  skipDownload: true
                }),
              downloadAndReconcileFn: async () =>
                modularResourceService.reconcileVisualVocabResource(resourceId, {
                  skipDownload: false,
                  forceDownload: true
                })
            })
            if (reconcileRes.outcome === 'recovered') {
              let appVersion: string | null = null
              try {
                const { app } = require('electron')
                const v = app?.getVersion?.()
                if (typeof v === 'string' && v.trim()) {
                  appVersion = v.trim()
                }
              } catch {
                // 单测环境忽略
              }
              const obs = databaseService.observeTaggerHealthyOrFingerprintChangedTx(
                encoderId,
                expectedFingerprint,
                appVersion
              )
              visualTaggerCoordinator.resetBreakerForGeneration(obs.currentGeneration)
              visualTaggerCoordinator.notifyRecoveryWake(encoderId, obs.currentGeneration, {
                includeNeedsAppUpdate: Boolean(
                  obs.appVersionChanged || obs.previousGeneration === 0
                )
              })
              this.updateItemStatus(item.id, 'pending', 0)
              return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
            }
            if (reconcileRes.outcome === 'pending_reconcile') {
              this.updateItemStatus(item.id, 'pending', 0)
              return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
            }
            const plainErrMsg =
              reconcileRes.failureCode === 'needs_app_update'
                ? t('需要更新应用后才能继续使用 AI 标签')
                : t('AI 标签不可用')
            databaseService.recordQueueVisualFailureTx({
              queueId: item.id,
              errorMessage: plainErrMsg,
              failureCode: reconcileRes.failureCode,
              encoderId,
              expectedFingerprint,
              markStateNonOk: reconcileRes.failureCode === 'needs_plugin_update'
            })
            if (fp) {
              databaseService.recordVideoSegmentVisualFailureTx({
                fileId: fp,
                segmentIndex: 0,
                errorMessage: plainErrMsg,
                failureCode: reconcileRes.failureCode,
                encoderId,
                expectedFingerprint,
                markStateNonOk: reconcileRes.failureCode === 'needs_plugin_update'
              })
            }
            this.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
            return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
          }

          if (visualDecision.kind === 'transient_retry') {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 视觉服务瞬态限流/加载中 (HTTP ${visualDecision.status})，上浮 Worker 执行退避重投: ${item.name}`
            )
            throw error
          }

          if (visualDecision.kind === 'unexpected_http') {
            const plainErrMsg = t('画面识别服务返回异常，请稍后重试')
            databaseService.recordQueueVisualFailureTx({
              queueId: item.id,
              errorMessage: plainErrMsg,
              failureCode: 'unexpected_http',
              encoderId,
              markStateNonOk: false
            })
            this.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
            return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
          }

          if (visualDecision.kind === 'inference_bounded_retry') {
            const nextRetries = databaseService.incrementQueueRetryCount(item.id)
            ;(item as any).retryCount = nextRetries
            if (nextRetries <= visualDecision.maxRetries) {
              this.updateItemStatus(item.id, 'pending', 0)
              return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
            }
            const plainErrMsg = t('画面识别暂时失败，请稍后重试')
            databaseService.recordQueueVisualFailureTx({
              queueId: item.id,
              errorMessage: plainErrMsg,
              failureCode: visualDecision.failureCode,
              encoderId,
              markStateNonOk: false
            })
            this.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
            return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
          }
        }

        // 若为底层 AI 引擎瞬态未就绪错误（如 503 模型加载中、连接被拒绝 ECONNREFUSED），
        // 绝不触发 Tier 1 降级；同时严禁在此提前置为 pending(0)（防与调度主循环竞态双跑），
        // 保持 analyzing 原样抛出，交由 AnalysisOrchestratorWorker 原地重仲裁与重试/降级。
        if (isTransientInfraError(error)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 遇到 AI 引擎瞬态未就绪错误，保持 analyzing 上浮交由外层重仲裁: ${item.name}`,
            error
          )
          throw error
        }

        // slice-3 双层仲裁：仅推理阶段（inference）**超时类**失败（如超大 PDF 推理超时），
        // 若 Tier 1 已产出可读命名，则降级为 completed (analysisStage 2) —— 这是规格 sanction 的
        // 唯一静默降级类（「Tier 2 超时或崩溃」，崩溃走上方瞬态重试路径）。
        // 其余推理阶段失败（AI 接口契约违规：缺 choices / 空响应 / 结果解析失败等系统性故障）
        // 一律落到下方 failed 终态并带上错误原因，由队列「失败/跳过原因」列 surfaced 给用户，
        // 严禁静默降级为 completed（AGENTS.md §2.9；2026-10-20 用户报告回归护栏：
        // analysis-error-classifier.test.ts + file-processor-stage2-persistence.test.ts）。
        if (allowTier1Fallback && tier1FallbackName) {
          logger.debug(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] Tier 2 AI 推理失败，自动降级 Tier 1 命名兜底: ${item.name} -> ${tier1FallbackName}`
          )
          // 补齐 is_analyzed：CPU 阶段的 Stage 2 事实/融合/视觉标签已即时落库（见上方落库块），
          // 但属性面板的 <TagList> 以 analysisResult.isAnalyzed 为渲染门控，
          // 而该值取自 workspace_files.is_analyzed。AI 降级路径历史上只更新队列状态，
          // 导致「已持久化的标签」在面板上一个都不显示（日志有标签、面板无标签）。
          // 自愈性：AI 阶段入口会按当前模式校验 stage 达标情况，
          // 未达标（如 full 需 stage 4）则自动撤销本标记并交由下次 AI 阶段重新判定，
          // 故此处补标不会把半成品永久固化为「已完成」。
          try {
            if (currentWorkspaceId && filePath) {
              await databaseService.markFileAnalyzed(currentWorkspaceId, filePath)
            }
          } catch (markAnalyzedError) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              '[分析队列] Tier 1 降级后补齐已分析标记失败（不影响标签落库）:',
              markAnalyzedError
            )
          }
          // 工单 05 终态 E（Tier-1 命名兜底）：CPU 阶段标签已即时落库，
          // 本路径同样必须固化 canonical 语义文本/向量（无 AI 标签也不得漏固化）。
          // 注意：本分支位于 catch 内，try 中的 fileFingerprint 已出作用域，
          // 故按路径反查指纹（查不到时固化入口自行按 missing 收敛，不阻断 completed）。
          const tier1Fingerprint = filePath
            ? databaseService.getFileFingerprintByPath(filePath)
            : null
          await solidifyCanonicalForTerminal('tier1_fallback', tier1Fingerprint ?? '')
          this.updateItemStatus(item.id, 'completed', 100, undefined, {
            analysisStage: 2
          })
          return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
        }

        this.updateItemStatus(item.id, 'failed', 100, errorMsg, { isTimeout })
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }
    } finally {
      fileAsrLease?.release()
      fileAsrLease = null
    }
  }

  /**
   * 高内聚 CPU 基线终态收口：CAS 非终态守卫 + Abort 前置/中置检查 + terminalKind 语义隔离。
   * 供 AnalysisOrchestratorWorker 在能力租约未授出（simple / tier1_fallback）或瞬态重试失败时统一调用。
   */
  async completeAsCpuOnly(
    item: AnalysisQueueItem,
    reason: string,
    terminalKind: 'simple' | 'tier1_fallback',
    signal?: AbortSignal,
    knownFingerprint?: string
  ): Promise<'completed' | 'aborted' | 'already_terminal'> {
    // 1. 入口 Abort 守卫：已取消立即回滚 pending(0)，严禁标 completed
    if (signal?.aborted) {
      this.updateItemStatus(item.id, 'pending', 0)
      return 'aborted'
    }

    // 2. CAS 非终态守卫：若 item 已为 completed 或 failed，幂等返回，绝不覆盖终态
    // （通过函数封装读取实时状态，避免 TS 控制流静态收窄在 await 边界后误判并发变更）
    const isTerminalStatus = (target: AnalysisQueueItem): boolean =>
      target.status === 'completed' || target.status === 'failed'

    if (isTerminalStatus(item)) {
      return 'already_terminal'
    }

    const filePath = (item as any).file_path || item.path
    let workspaceId = item.workspaceId
    if (!workspaceId && filePath) {
      try {
        const rootDir = await databaseService.findRootWorkspaceDirectory(filePath)
        workspaceId = rootDir?.id
      } catch (err) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] completeAsCpuOnly 回捞工作区归属失败: ${filePath}`,
          err
        )
      }
    }

    const fingerprint =
      knownFingerprint ||
      (filePath ? databaseService.getFileFingerprintByPath(filePath) : null) ||
      ''

    // 3. markFileAnalyzed 前再次检查 Abort 与终态
    if (signal?.aborted) {
      this.updateItemStatus(item.id, 'pending', 0)
      return 'aborted'
    }
    if (isTerminalStatus(item)) {
      return 'already_terminal'
    }

    if (workspaceId && filePath) {
      try {
        await databaseService.markFileAnalyzed(workspaceId, filePath)
      } catch (markErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] completeAsCpuOnly 补齐已分析标记失败 (reason=${reason}): ${item.name}`,
          markErr
        )
      }
    }

    // 异步操作后再次校验 Abort 与终态
    if (signal?.aborted) {
      this.updateItemStatus(item.id, 'pending', 0)
      return 'aborted'
    }
    if (isTerminalStatus(item)) {
      return 'already_terminal'
    }

    // 4. 严格按 terminalKind 固化 canonical 语义文本/向量（契约保证永不抛异常）
    await solidifyCanonicalForTerminal(terminalKind, fingerprint)

    if (signal?.aborted) {
      this.updateItemStatus(item.id, 'pending', 0)
      return 'aborted'
    }
    if (isTerminalStatus(item)) {
      return 'already_terminal'
    }

    // 5. FTS 同步 + 置 completed(100, analysisStage: 2) + 防抖触发云同步
    if (fingerprint) {
      queueFtsSync(fingerprint)
    }
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] CPU 基线终态收口完成 (terminalKind=${terminalKind}, reason=${reason}): ${item.name}`
    )
    this.updateItemStatus(item.id, 'completed', 100, undefined, { analysisStage: 2 })
    cloudSyncWorker.triggerSync(2000)
    return 'completed'
  }

  /**
   * 中止哨兵：若 signal 已被 abort，抛出标准 AbortError。
   *
   * 为什么需要显式检查：CPU 内容提取依赖 markitdown / Omni 等原生调用，
   * 这些调用无法被 AbortSignal 打断，也不会抛出 AbortError。
   * 若不在阶段边界主动检查，pause() 触发的 abort() 将成为一个空动作 ——
   * 信号被置为 aborted 却无人读取，导致用户点击暂停后文件继续被逐个分析。
   *
   * 抛出的错误会被 processFile 的 catch 识别（name === 'AbortError'），
   * 将队列项恢复为 pending 而非标记失败。
   */
  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      const error = new Error('Aborted')
      error.name = 'AbortError'
      throw error
    }
  }

  /**
   * 低置信度 Magika 结果净化
   * 当 magika 识别分数低于阈值 (0.8) 时，magika 的 extensions 判断不可靠，
   * 将 extensions 修正为磁盘真实扩展名，避免低置信度误判（如带 BOM 的中文 txt
   * 被识别为 powershell）污染 category 并触发扩展名弹窗。
   * 无磁盘扩展名时清空 extensions（无扩展名文件由 getEnhancedFileInfo 按阈值决策）。
   */
  private sanitizeMagikaCategory(
    magikaCategory: MagikaCategory | null,
    filePath: string
  ): MagikaCategory | null {
    if (!magikaCategory || typeof magikaCategory === 'string') return magikaCategory

    const score = magikaCategory.score ?? 0
    if (score >= 0.8) return magikaCategory

    const diskExt = path.extname(filePath).toLowerCase().replace(/^\./, '')
    if (!diskExt) {
      return { ...magikaCategory, extensions: [] }
    }
    return { ...magikaCategory, extensions: [diskExt] }
  }

  /**
   * 保存云端分析结果到数据库
   */
  async saveCloudResultToDB(
    item: AnalysisQueueItem,
    fileFingerprint: string,
    data: any,
    isCloudCache: boolean,
    workspaceId: number
  ): Promise<void> {
    return saveCloudResult(
      item,
      fileFingerprint,
      data,
      isCloudCache,
      workspaceId,
      this.getModelName.bind(this)
    )
  }

  /**
   * 处理空文件
   */
  async handleEmptyFile(item: AnalysisQueueItem, workspaceId: number): Promise<void> {
    return handleEmptyFile(item, workspaceId)
  }

  /**
   * Helper to compute the final file type and smart name based on Magika category
   */
  private getEnhancedFileInfo(
    originalName: string,
    originalType: string,
    filePath: string,
    magikaCategory: MagikaCategory | null
  ): { fileType: string; smartName: string } {
    const diskExt = path.extname(filePath).toLowerCase()
    let fileType = normalizeFileExtension(diskExt || originalType)
    let smartName = originalName || path.basename(filePath) || '未知文件'

    // 仅当原文件无扩展名时，尝试使用 Magika 结果补全
    if (!diskExt && magikaCategory && typeof magikaCategory !== 'string') {
      // 仅当 Magika 结果可靠时才使用其扩展名
      const isMagikaReliable =
        magikaCategory.group &&
        magikaCategory.group !== 'unknown' &&
        (magikaCategory.score ?? 1) >= 0.6

      if (isMagikaReliable) {
        const magikaExt =
          magikaCategory.extensions && magikaCategory.extensions.length > 0
            ? magikaCategory.extensions[0]
            : magikaCategory.label

        if (magikaExt && magikaExt.trim() !== '') {
          const newExt = normalizeFileExtension(magikaExt)

          // Only update if it's not a generic fallback like "empty"
          if (newExt !== '.empty' && newExt !== '.' && newExt !== '') {
            fileType = newExt
          }
        }
      }
    }

    // 确保 smartName 的扩展名与最终确定的 fileType 一致，并防止产生重复后缀（如 .pdf.pdf）
    if (fileType) {
      const targetExt = fileType.startsWith('.') ? fileType : `.${fileType}`
      smartName = smartName
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim()
        .replace(/^[\s"'“”‘’`″‟′,，;；:：{_.\-]+/, '')
        .replace(/[\s"'“”‘’`″‟′,，;；:：}_.\-]+$/, '')

      // eslint-disable-next-line no-constant-condition
      while (true) {
        const match = smartName.match(/\.[a-zA-Z0-9]+$/)
        if (match) {
          smartName = smartName.substring(0, match.index)
        } else {
          break
        }
      }
      smartName = cleanSmartName(smartName, originalName || path.basename(filePath)).trim()
      smartName = smartName + targetExt
    } else {
      smartName = cleanSmartName(smartName, originalName || path.basename(filePath)).trim()
    }
    return { fileType, smartName }
  }

  async applyMockResult(itemId: number, filePath: string, workspaceId: number): Promise<boolean> {
    const mockJsonPath = process.env.TEST_MOCK_JSON_PATH!
    const fileName = path.basename(filePath)
    try {
      if (!this.mockData) {
        if (!fs.existsSync(mockJsonPath)) return false
        this.mockData = JSON.parse(fs.readFileSync(mockJsonPath, 'utf-8'))
      }

      const mockWorkspaceFile = this.mockData.workspace_files.find(
        (f: any) =>
          f.name &&
          f.name.toLowerCase() === fileName.toLowerCase() &&
          (f.is_analyzed === 1 || f.is_analyzed === true)
      )
      if (!mockWorkspaceFile) return false

      const fingerprint = mockWorkspaceFile.file_fingerprint
      const fileData = this.mockData.files.find((f: any) => f.file_fingerprint === fingerprint)
      if (!fileData) return false

      const db = databaseService.db!
      const directoryId = await databaseService.addDirectory(path.dirname(filePath), workspaceId)

      const now = new Date().toISOString()

      db.prepare(
        `
        INSERT INTO files (file_fingerprint, smart_name, description, size, extension, file_group, author, language, created_at, modified_at, accessed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET
          smart_name = COALESCE(excluded.smart_name, smart_name),
          description = COALESCE(excluded.description, description)
      `
      ).run(
        fingerprint,
        fileData.smart_name || fileName,
        fileData.description || '',
        fileData.size || 0,
        normalizeFileExtension(fileData.type || fileData.extension || fileName),
        fileData.category ? JSON.stringify(fileData.category) : null,
        fileData.author || '',
        normalizeLangCode(fileData.language),
        now,
        now,
        now
      )

      db.prepare(
        `
        INSERT INTO file_contents (file_fingerprint, quality_score)
        VALUES (?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET quality_score = COALESCE(excluded.quality_score, quality_score)
      `
      ).run(fingerprint, fileData.quality_score || 5)

      db.prepare(
        `
        INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, last_analyzed_at, created_at, modified_at, accessed_at, file_size, mtime_ms, is_ignored)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, path) DO UPDATE SET is_analyzed = 1, file_fingerprint = excluded.file_fingerprint, last_analyzed_at = ?, modified_at = ?, file_size = excluded.file_size, mtime_ms = excluded.mtime_ms, is_ignored = excluded.is_ignored
      `
      ).run(
        fingerprint,
        workspaceId,
        directoryId,
        filePath,
        fileName,
        now,
        now,
        now,
        now,
        fileData.size || 0,
        0,
        shouldIgnoreFile(filePath, fileName, this.getCachedIgnoreRules()) ? 1 : 0,
        now,
        now
      )

      const mockTagsList = this.mockData.file_tags_private || this.mockData.file_tags
      if (this.mockData.file_tag_relations && mockTagsList) {
        // 清理该文件的所有旧标签关联，避免多次 mock 累积过期数据
        db.prepare('DELETE FROM file_tag_relations WHERE file_fingerprint = ?').run(fingerprint)

        const relations = this.mockData.file_tag_relations.filter(
          (r: any) => r.file_fingerprint === fingerprint
        )
        for (const rel of relations) {
          const tag = mockTagsList.find(
            (t: any) =>
              (t.code && t.code === rel.tag_code) ||
              (t.id !== undefined && rel.tag_id !== undefined && t.id === rel.tag_id)
          )
          if (tag) {
            const tagCode = tag.code || `user.${tag.name}`
            const viaParentCode = rel.via_parent_code || ''
            // mock 回灌须显式携带 tag_group，否则落 DEFAULT '' 不进属性面板分组视图；
            // 夹具未声明分组时按分析引擎产出归 'ai'（勿依赖 insertTagToDb 的 'fact' 缺省）
            const mockGroup = isTagProvenanceGroup(rel.tag_group) ? rel.tag_group : 'ai'

            // (PRD-0057 S4 / GH #714) 旁路闸门：mock 回灌准入裁决。
            // 传入维度名黑名单激活 R-G2-07 按名拒绝：AI 误将维度名（如「作者」）作为内容标签时拦截。
            const verdict = isTagAdmissible({
              name: tag.name,
              tagGroup: mockGroup,
              dimensionNames: ConfigDbManager.getInstance().getDimensionNameBlacklist()
            })
            if (verdict.outcome === 'rejected') {
              logger.debug(
                LogCategory.ANALYSIS_QUEUE,
                `[tag-admissibility] ${verdict.rule} 拒绝 mock 标签入库: "${tag.name}" (${verdict.reason})`
              )
              continue
            }

            // 严格遵守 A/B 分离，file_tags_private.parent_codes 保留标签自身的稳定拓扑声明（若夹具已声明），
            // 严禁将单次标注关系的 viaParentCode 反向灌入 file_tags_private.parent_codes
            const tagParentCodes = tag.parent_codes || '[]'
            db.prepare(
              'INSERT OR IGNORE INTO file_tags_private (code, name, parent_codes) VALUES (?, ?, ?)'
            ).run(tagCode, tag.name, tagParentCodes)

            // 运行时计算并记录整个链路的父级到 code_path 和 name_path
            const relCodePath =
              typeof rel.code_path === 'string' && rel.code_path.trim() ? rel.code_path.trim() : ''
            const relNamePath =
              typeof rel.name_path === 'string' && rel.name_path.trim() ? rel.name_path.trim() : ''

            const fileCat = getFileCategory(filePath)
            const topologyContext = {
              category: fileCat,
              fileCategory: fileCat,
              filePath
            }

            const materialized = resolveRuntimeMaterializedPath({
              db,
              tagCode,
              viaParentCode,
              tagName: tag.name,
              existingCodePath: relCodePath,
              existingNamePath: relNamePath,
              context: topologyContext
            })

            if (!materialized.codePath) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[file-processor] 夹具标签不符合媒体领域门控，已拦截丢弃: tag=${tagCode}, via=${viaParentCode}, file=${filePath}`
              )
              continue
            }

            const finalCodePath = materialized.codePath

            // 模型 B：先经唯一收口 ensureTagPath 取 path_id；非法 code_path 按契约 warn + 记 CONSTRAINT 后跳过
            let pathId: number
            try {
              pathId = ensureTagPath(db, finalCodePath)
            } catch (err) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[file-processor][CONSTRAINT] mock 标签非法 code_path，跳过: tag=${tagCode}, codePath=${finalCodePath}, error=${err instanceof Error ? err.message : String(err)}`
              )
              continue
            }
            const nowMs = Date.now()
            db.prepare(
              `INSERT OR IGNORE INTO file_tag_relations (
                 file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at, meta
               ) VALUES (?, ?, ?, ?, ?, 1.0, 'rule', 0, ?, ?, '{}')`
            ).run(fingerprint, tagCode, viaParentCode, pathId, mockGroup, nowMs, nowMs)
          }
        }
      }

      queueFtsSync(fingerprint)

      this.updateItemStatus(itemId, 'completed', 100)
      return true
    } catch (e) {
      return false
    }
  }
}

/**
 * `safeTruncateUtf8Bytes` 已上移至 `@firefly/shared`，供 Electron 主进程各处（文件处理器、云端同步 Worker）
 * 共享同一字节边界截断实现，避免两份实现漂移。此处保留再导出，兼容既有对本模块的引用。
 */
export { safeTruncateUtf8Bytes }
