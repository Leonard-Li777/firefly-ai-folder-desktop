import path from 'node:path'
import type { AnalysisQueueItem, AnalysisStats } from '@firefly/types'
import {
  LogCategory,
  logger,
  applyMarkitdownBenchmark,
  normalizeFileExtension
} from '@firefly/shared'
import { getCpuTargetStage, resolveAchievedStage } from '../../../config/analysis-mode'
import { databaseService } from '../../database/database-service'
import { resolveMergedFileGroupInTx } from '../../database/dao/file-dao/file-crud'
import { resolveUniqueSmartNameWithDb } from '../../database/dao/file-dao/smart-name-unique'
import { compressTextAsync, compressJsonAsync } from '../../../utils/text-compressor'
import {
  NSFW_PERCEPTION_PIPELINE_VERSION,
  sanitizePureFileExif,
  extractPerceptionSnapshot,
  mergePerceptionIntoContentMeta
} from '../../../utils/exif-sanitizer'
import { executeProTagReconciliation } from '@pro'
import { omniClient } from '../../../services/omni-client'
import { shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import { queueBodyFtsSync, queueFtsSync } from '../fts-sync-hooks'
import { cloudSyncWorker } from '../../ai/cloud-sync-worker'
import { solidifyCanonicalForTerminal } from '../canonical-text-service'
import { StaleWriteError } from '../../database/dao/file-dao'
import { handleStaleWriteError, saveLocalAnalysisResult } from './save-local-cache-result'
import { shouldPersistStage2TagsBeforePhaseReturn } from './stage2-tag-persistence-policy'
import { preResolveAndReconcileTags } from './pre-resolve-candidates'
import { getFallbackLyrics } from './fallback-lyrics'
import { getPersistedAnalysisStatsFromDB } from './db-analysis-state'
import {
  isRendererThumbnailCapable,
  isThumbnailVisualAnalysisCapable
} from '../../filesystem/renderer-thumbnail-extensions'
import { computeVisualCapabilityFingerprint } from '../../system/workspace-analysis-context'
import { hasStage2ThumbnailVisualOutput } from './stage2-thumbnail-visual-enrichment'
import { getMimeType } from '@firefly/core-engine'
import {
  type CpuPhaseOutcome,
  type FileProcessorHost,
  type Stage1Artifact,
  type Stage2Artifact,
  cpuPhaseElapsedMs,
  resolveRetagMediaKind,
  createRetagCompletedHandler,
  buildAppliedCapabilities
} from './stage-shared'

export type Stage2PersistOutcome =
  | { readonly kind: 'terminal'; readonly cpuOutcome?: CpuPhaseOutcome }
  | { readonly kind: 'continue'; readonly activeLrc: string | null }

export async function runStage2TagAndPersist(
  stage1: Stage1Artifact,
  stage2: Stage2Artifact,
  host: FileProcessorHost
): Promise<Stage2PersistOutcome> {
  const {
    item,
    phase,
    signal,
    filePath,
    currentWorkspaceId,
    workspaceCtx,
    analysisMode,
    db,
    timer,
    initialStage,
    language,
    existingBasicData
  } = stage1
  const {
    fileFingerprint,
    anydocResult,
    magikaCategory,
    magikaGroup,
    enhancedFileType,
    enhancedSmartName,
    effectiveExt,
    isImage,
    isAudioOrVideo,
    isVideo,
    canSkipContentExtraction,
    contentResult,
    thumbnailRelativePath,
    stage1Benchmark,
    markitdownBenchmark,
    stats,
    preflightContext,
    omniDescription,
    cpuNameIsMachine,
    fileInfo,
    resolvedAuthor
  } = stage2
  const effectiveParams = workspaceCtx.effectiveConfig.effectiveParams
  const capabilities = workspaceCtx.effectiveConfig.capabilities

  // 无论文件是否已存在，都使用 UPSERT 写入/更新 Magika 分类（category）、作者（author）及 description（来自多模态感知兜底）：
  // - simple 模式下 magikaCategory 来自本地 Magika CLI
  // - document/full 模式下 magikaCategory 来自 MarkitdownServer 的 serverResult.magika（或本地兜底）
  // 否则并行 CPU 阶段提前返回时，从 Server 获取的 magika 数据将无法落库，
  // 导致文件属性面板元数据 Tab 的 Magika 字段缺失
  // 写入 files.smart_name 与 files.file_group 统一收口于单一 BEGIN IMMEDIATE 事务，消除并发 TOCTOU 并保护 user 决策
  // @pitfall: 覆写 file_group 必须经 resolveMergedFileGroupInTx 合并保留 user_ignored_extensions，且保留 user 更名后的 extension | 详见 docs/specs/extension-reconciliation-omni-magika-ssot-spec.md §2.3
  const incomingFileGroupJson = JSON.stringify(
    magikaCategory || { mime_type: getMimeType(enhancedFileType) }
  )
  db.transaction(() => {
    const uniqueSmartName =
      fileInfo.name && currentWorkspaceId != null
        ? resolveUniqueSmartNameWithDb(db, fileInfo.name, fileFingerprint, currentWorkspaceId)
        : fileInfo.name
    const mergedFileGroup = resolveMergedFileGroupInTx(db, fileFingerprint, incomingFileGroupJson)
    db.prepare(
      `
        INSERT INTO files (file_fingerprint, smart_name, smart_name_source, size, extension, file_group, author, description, created_at, modified_at, accessed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET
          file_group = COALESCE(NULLIF(excluded.file_group, ''), files.file_group),
          smart_name = CASE
            WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.smart_name
            ELSE COALESCE(excluded.smart_name, files.smart_name)
          END,
          smart_name_source = CASE
            WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.smart_name_source
            WHEN excluded.smart_name IS NOT NULL THEN excluded.smart_name_source
            ELSE files.smart_name_source
          END,
          author = COALESCE(excluded.author, files.author),
          description = COALESCE(excluded.description, files.description)
        `
    ).run(
      fileFingerprint,
      uniqueSmartName,
      cpuNameIsMachine ? 'machine' : null,
      stats.size,
      normalizeFileExtension(enhancedFileType),
      mergedFileGroup,
      resolvedAuthor,
      omniDescription || null,
      new Date(stats.birthtime).toISOString(),
      new Date(stats.mtime).toISOString(),
      new Date(stats.atime).toISOString()
    )
  }).immediate()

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
    const basePerceptionSnapshot = extractPerceptionSnapshot(contentResult.metadata)
    const perceptionSnapshot =
      Object.keys(basePerceptionSnapshot).length > 0
        ? { ...basePerceptionSnapshot, pipeline_version: NSFW_PERCEPTION_PIPELINE_VERSION }
        : basePerceptionSnapshot
    const existingMetaRow = db
      .prepare('SELECT meta FROM file_contents WHERE file_fingerprint = ?')
      .get(fileFingerprint) as { meta?: string } | undefined
    const nextContentMeta = mergePerceptionIntoContentMeta(
      existingMetaRow?.meta,
      perceptionSnapshot,
      true
    )

    const [compressedContent, compressedExif, compressedLrc, compressedOcr, compressedAsr] =
      await Promise.all([
        compressTextAsync(contentResult.content ?? null),
        compressJsonAsync(pureExifMetadata),
        compressTextAsync(finalLrc),
        compressTextAsync(detectedOcrText ?? null),
        compressTextAsync(detectedAudioTranscript ?? null)
      ])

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
      compressedContent,
      compressedExif,
      compressedLrc,
      compressedOcr,
      compressedAsr,
      nextContentMeta
    )

    const dbEpoch =
      typeof (databaseService as any).getDbEpoch === 'function'
        ? (databaseService as any).getDbEpoch()
        : 0
    queueBodyFtsSync(fileFingerprint, dbEpoch)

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
  if (shouldPersistStage2TagsBeforePhaseReturn(phase, analysisMode, Boolean(preflightContext))) {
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
    let cpuStatsToPush: AnalysisStats | null = null
    try {
      const cpuTimerStats = await host.collectAnalysisStats(timer, effectiveParams.analysisMode)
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
      const hasThumbVisualOutput = hasStage2ThumbnailVisualOutput({
        filePath,
        isImage,
        isVideo,
        hasThumbnail: Boolean(thumbnailRelativePath),
        anydocResult
      })
      const isSimpleTerminalMode = analysisMode !== 'full' && analysisMode !== 'quick_name'
      const shouldRecordSimpleVisualEmpty =
        isSimpleTerminalMode &&
        !isImage &&
        !isVideo &&
        isThumbnailVisualAnalysisCapable(filePath) &&
        Boolean(thumbnailRelativePath) &&
        !hasThumbVisualOutput &&
        !signal?.aborted &&
        !(anydocResult as any)?.degraded
      ;(cpuStatsWithBenchmark as any).analysisMode = effectiveParams.analysisMode
      ;(cpuStatsWithBenchmark as any).appliedCapabilities = buildAppliedCapabilities({
        ocrModelSize: effectiveParams.ocrModelSize,
        asrEffectivelyEnabled: capabilities.asrEffectivelyEnabled,
        enableOfficeCover: effectiveParams.enableOfficeCover,
        analysisStage: cpuCompletionStage,
        isImage,
        isVideo,
        videoVisualAnalysisEnabled: capabilities.videoVisualAnalysisEnabled,
        nsfwEffectivelyEnabled: capabilities.nsfwEffectivelyEnabled,
        hasThumbnail: Boolean(thumbnailRelativePath),
        hasRendererThumbnailVisualOutput: hasThumbVisualOutput
      })
      ;(cpuStatsWithBenchmark as any).attempted_empty = {
        fileFingerprint,
        ocrModelSize: effectiveParams.ocrModelSize,
        asrDurationSec: isVideo
          ? effectiveParams.videoAsrDurationSec
          : effectiveParams.audioAnalysisDurationSec,
        ocrEmpty: effectiveParams.enableImageOcr && !hadOcrText,
        asrEmpty: capabilities.asrEffectivelyEnabled && !hadAsrText,
        ...(shouldRecordSimpleVisualEmpty
          ? {
              visualEmpty: true,
              visualEmptyFp: computeVisualCapabilityFingerprint(workspaceCtx.effectiveConfig)
            }
          : {})
      }
      cpuStatsToPush = cpuStatsWithBenchmark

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
        shouldIgnoreFile(filePath, path.basename(filePath), host.getCachedIgnoreRules()) ? 1 : 0,
        new Date().toISOString()
      )

      const wsFileRow = db
        .prepare(`SELECT id FROM workspace_files WHERE workspace_id = ? AND path = ?`)
        .get(currentWorkspaceId, filePath) as { id?: number } | undefined
      if (wsFileRow?.id) {
        try {
          await databaseService.updateFileAnalysisResult(String(wsFileRow.id), {
            contentHash: fileFingerprint,
            analysisStats: cpuStatsWithBenchmark,
            thumbnailPath: thumbnailRelativePath || undefined
          })
          // 后端 Sharp/Omni 无法出图的 3D/CAD/设计/字体格式（如 .step/.igs/.blend/.ttf 等）：
          // 阶段 2 落库后若仍无缩略图，立即投递到单并发隐藏窗口渲染补图队列（重新分析时强制清除历史失败黑名单），
          // 避免受 IdleBackfill 冷却阻塞导致「重新分析后一直无缩图」。
          if (
            !thumbnailRelativePath &&
            !process.env.VITEST &&
            isRendererThumbnailCapable(filePath)
          ) {
            void import('../../filesystem/renderer-thumbnail-backfill-service')
              .then(({ rendererThumbnailBackfillService }) => {
                rendererThumbnailBackfillService.enqueue(
                  [
                    {
                      filePath,
                      fileFingerprint,
                      workspaceId: currentWorkspaceId,
                      workspaceFileId: wsFileRow.id,
                      origin: item.forceReanalyze ? 'manual' : 'auto',
                      missingReasons: ['missing_thumbnail']
                    }
                  ],
                  { forceRetry: Boolean(item.forceReanalyze) }
                )
              })
              .catch(err => {
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  `[分析队列] 投递后台渲染补图失败 (${item.name}):`,
                  err?.message || err
                )
              })
          }
        } catch (err) {
          if (err instanceof StaleWriteError) {
            handleStaleWriteError(err, item, (id, status, progress, errorMsg) =>
              host.updateItemStatus(id, status, progress, errorMsg)
            )
          }
          throw err
        }
      }
    } catch (saveCpuError) {
      if (saveCpuError instanceof StaleWriteError || (saveCpuError as any)?.name === 'AbortError') {
        throw saveCpuError
      }
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 实时保存 CPU 阶段耗时失败:', saveCpuError)
    }
    // 关键防护：仅在任务未被完成时置为 pending 等待 GPU；
    // 若 GPU 消费者已完成本任务（或已在分析中），严禁覆盖已完成状态引发重析死循环
    if (item.status !== 'completed') {
      host.updateItemStatus(item.id, 'pending', 50, undefined, {
        analysisStage: cpuCompletionStage,
        ...(cpuStatsToPush ? { analysisStats: cpuStatsToPush } : {})
      })
    }
    return {
      kind: 'terminal',
      cpuOutcome: {
        outcome: 'proceed',
        fingerprint: fileFingerprint,
        cpuSkipped: stage1.cpuSkipped
      }
    }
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

    host.updateItemStatus(item.id, 'analyzing', 80, undefined, {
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
      host.collectAnalysisStats,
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
      null,
      (id, status, progress, err) => host.updateItemStatus(id, status, progress, err)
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
        resolveControlledCode: (lemma: string) => databaseService.findTagCodeByLemma(lemma)?.tagCode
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
    const analysisStats = await host.collectAnalysisStats(timer, effectiveParams.analysisMode)
    const analysisStatsWithBenchmark = applyMarkitdownBenchmark(
      analysisStats,
      markitdownBenchmark,
      stage1Benchmark
    )
    analysisStatsWithBenchmark.analysis_stage = cpuCompletionStage
    const hadOcrTextSimple = Boolean((anydocResult as any)?.ocrText)
    const hadAsrTextSimple = Boolean((anydocResult as any)?.audioTranscript)
    const hasThumbVisualOutputSimple = hasStage2ThumbnailVisualOutput({
      filePath,
      isImage,
      isVideo,
      hasThumbnail: Boolean(thumbnailRelativePath),
      anydocResult
    })
    const shouldRecordSimpleVisualEmptySerial =
      !isImage &&
      !isVideo &&
      isThumbnailVisualAnalysisCapable(filePath) &&
      Boolean(thumbnailRelativePath) &&
      !hasThumbVisualOutputSimple &&
      !signal?.aborted &&
      !(anydocResult as any)?.degraded
    ;(analysisStatsWithBenchmark as any).analysisMode = effectiveParams.analysisMode
    ;(analysisStatsWithBenchmark as any).appliedCapabilities = buildAppliedCapabilities({
      ocrModelSize: effectiveParams.ocrModelSize,
      asrEffectivelyEnabled: capabilities.asrEffectivelyEnabled,
      enableOfficeCover: effectiveParams.enableOfficeCover,
      analysisStage: cpuCompletionStage,
      isImage,
      isVideo,
      videoVisualAnalysisEnabled: capabilities.videoVisualAnalysisEnabled,
      nsfwEffectivelyEnabled: capabilities.nsfwEffectivelyEnabled,
      hasThumbnail: Boolean(thumbnailRelativePath),
      hasRendererThumbnailVisualOutput: hasThumbVisualOutputSimple
    })
    ;(analysisStatsWithBenchmark as any).attempted_empty = {
      fileFingerprint,
      ocrModelSize: effectiveParams.ocrModelSize,
      asrDurationSec: isVideo
        ? effectiveParams.videoAsrDurationSec
        : effectiveParams.audioAnalysisDurationSec,
      ocrEmpty: effectiveParams.enableImageOcr && !hadOcrTextSimple,
      asrEmpty: capabilities.asrEffectivelyEnabled && !hadAsrTextSimple,
      ...(shouldRecordSimpleVisualEmptySerial
        ? {
            visualEmpty: true,
            visualEmptyFp: computeVisualCapabilityFingerprint(workspaceCtx.effectiveConfig)
          }
        : {})
    }
    try {
      await databaseService.updateFileAnalysisResult(workspaceFile.id, {
        analysisStats: analysisStatsWithBenchmark,
        syncStatus: 4
      })
      if (!thumbnailRelativePath && !process.env.VITEST && isRendererThumbnailCapable(filePath)) {
        const wsIdNum = Number(workspaceFile.id)
        void import('../../filesystem/renderer-thumbnail-backfill-service')
          .then(({ rendererThumbnailBackfillService }) => {
            rendererThumbnailBackfillService.enqueue(
              [
                {
                  filePath,
                  fileFingerprint,
                  workspaceId: currentWorkspaceId,
                  workspaceFileId: Number.isFinite(wsIdNum) ? wsIdNum : undefined,
                  origin: item.forceReanalyze ? 'manual' : 'auto',
                  missingReasons: ['missing_thumbnail']
                }
              ],
              { forceRetry: Boolean(item.forceReanalyze) }
            )
          })
          .catch(err => {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 投递后台渲染补图失败 (${item.name}):`,
              err?.message || err
            )
          })
      }
    } catch (err) {
      if (err instanceof StaleWriteError) {
        handleStaleWriteError(err, item, (id, status, progress, errorMsg) =>
          host.updateItemStatus(id, status, progress, errorMsg)
        )
      }
      throw err
    }

    timer.printSummary()
    host.updateItemStatus(item.id, 'completed', 100, undefined, {
      analysisStats: analysisStatsWithBenchmark,
      analysisStage: cpuCompletionStage
    })
    return { kind: 'terminal' }
  }

  return { kind: 'continue', activeLrc }
}

export async function completeAsCpuOnlyImpl(params: {
  item: AnalysisQueueItem
  reason: string
  terminalKind: 'simple' | 'tier1_fallback'
  signal?: AbortSignal
  knownFingerprint?: string
  updateItemStatus: FileProcessorHost['updateItemStatus']
}): Promise<'completed' | 'aborted' | 'already_terminal'> {
  const { item, reason, terminalKind, signal, knownFingerprint, updateItemStatus } = params
  // 1. 入口 Abort 守卫：已取消立即回滚 pending(0)，严禁标 completed
  if (signal?.aborted) {
    updateItemStatus(item.id, 'pending', 0)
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
    knownFingerprint || (filePath ? databaseService.getFileFingerprintByPath(filePath) : null) || ''

  // 3. markFileAnalyzed 前再次检查 Abort 与终态
  if (signal?.aborted) {
    updateItemStatus(item.id, 'pending', 0)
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
    updateItemStatus(item.id, 'pending', 0)
    return 'aborted'
  }
  if (isTerminalStatus(item)) {
    return 'already_terminal'
  }

  // 4. 严格按 terminalKind 固化 canonical 语义文本/向量（契约保证永不抛异常）
  await solidifyCanonicalForTerminal(terminalKind, fingerprint)

  if (signal?.aborted) {
    updateItemStatus(item.id, 'pending', 0)
    return 'aborted'
  }
  if (isTerminalStatus(item)) {
    return 'already_terminal'
  }

  // 5. FTS 同步 + 回捞 CPU 阶段 analysis_stats + 置 completed(100, analysisStage: 2) + 防抖触发云同步
  if (fingerprint) {
    queueFtsSync(fingerprint)
  }
  // 从数据库回捞 CPU 阶段已落库的 analysis_stats（包含 performance.fresh.durationMs），
  // 确保标准分析模式（无 GPU 阶段）及 GPU 降级收口时，分析队列同样推送并展示分析耗时。
  const cpuAnalysisStats = getPersistedAnalysisStatsFromDB(
    databaseService.db,
    fingerprint,
    item.analysisStats,
    `completeAsCpuOnly reason=${reason}: ${item.name}`
  )
  logger.debug(
    LogCategory.ANALYSIS_QUEUE,
    `[分析队列] CPU 基线终态收口完成 (terminalKind=${terminalKind}, reason=${reason}): ${item.name}`
  )
  updateItemStatus(item.id, 'completed', 100, undefined, {
    analysisStage: 2,
    ...(cpuAnalysisStats ? { analysisStats: cpuAnalysisStats } : {})
  })
  cloudSyncWorker.triggerSync(2000)
  return 'completed'
}
