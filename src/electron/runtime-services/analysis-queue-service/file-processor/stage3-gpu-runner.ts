import fs from 'node:fs'
import path from 'node:path'
import type { SmartNameSource } from '@firefly/types'
import {
  LogCategory,
  logger,
  FileCategory,
  isCategory,
  cleanSmartName,
  isSmartNameCopied,
  isControlledTagCode,
  normalizeFileExtension,
  calculateFileFingerprint,
  type ControlledTagPrefix,
  type PrivateTagPrefix
} from '@firefly/shared'
import {
  getMimeType,
  hasSubstantiveContent,
  normalizeAndAssertPipelineTagInput,
  type FileInfoInput,
  type PipelineTagInput
} from '@firefly/core-engine'
import { executeProPreflightAsync, executeProTagReconciliation } from '@pro'
import {
  isAiStageEnabled,
  isAnalysisComplete,
  isStageSufficientForMode,
  resolveAchievedStage,
  getAiTargetStage
} from '../../../config/analysis-mode'
import { databaseService } from '../../database/database-service'
import { omniService } from '../../system/omni-service'
import { omniClient } from '../../../services/omni-client'
import { thumbnailService } from '../../filesystem/thumbnail-service'
import { shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import { queueFtsSync } from '../fts-sync-hooks'
import { solidifyCanonicalForTerminal } from '../canonical-text-service'
import { getFileStageFromDB } from './db-analysis-state'
import { bumpRetagEpoch, validateRetagEpochStrict } from './stage-reuse-planner'
import { processLocalAnalysis } from './process-local-analysis'
import { processQuickNameAnalysis } from './process-quick-name-analysis'
import { saveLocalAnalysisResult } from './save-local-cache-result'
import { resolveFileDescription } from './resolve-file-description'
import { tagErrorPhase } from './analysis-error-classifier'
import { preResolveAndReconcileTags } from './pre-resolve-candidates'
import {
  type FileProcessorHost,
  type Stage1GpuEntryContext,
  cpuPhaseElapsedMs,
  resolveRetagMediaKind,
  createRetagCompletedHandler,
  throwIfAborted,
  getEnhancedFileInfo
} from './stage-shared'
import { resolveArbitratedSmartName } from './stage3-ai-runner'
import { prepareVideoNamingContext } from './video-timeline-context'
import { isThumbnailVisualAnalysisCapable } from '../../filesystem/renderer-thumbnail-extensions'
import { computeVisualCapabilityFingerprint } from '../../system/workspace-analysis-context'
import {
  getExistingBasicData,
  resolveEffectiveDirectoryContextForInference,
  applyEffectiveNamingTemplatePostReconciliation,
  upsertGpuFallbackFingerprintRecords,
  restoreGpuStage2TagContext
} from './stage-persistence-helpers'

export async function runStage3GpuPhase(
  ctx: Stage1GpuEntryContext,
  host: FileProcessorHost,
  setTier1Fallback: (name: string | null) => void
): Promise<void> {
  const {
    item,
    cpuSkipped,
    signal,
    filePath,
    currentWorkspaceId,
    workspaceCtx,
    analysisMode,
    db,
    timer,
    initialStage,
    currentStats,
    rootWorkspaceDir,
    isSpeedy,
    language
  } = ctx
  const deps = host.getDependencies()
  const effectiveParams = workspaceCtx.effectiveConfig.effectiveParams
  const capabilities = workspaceCtx.effectiveConfig.capabilities

  // 进入 AI 阶段前检查中止：AI 推理耗时较长，若用户已点击暂停则不应再启动
  throwIfAborted(signal)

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
    host.updateItemStatus(item.id, 'completed', 100)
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

  const existingWorkspaceFile = host.selectWorkspaceFile(currentWorkspaceId, filePath) as any
  let fileFingerprint = existingWorkspaceFile?.file_fingerprint
  if (!fileFingerprint) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] GPU 阶段发现文件尚未记录指纹 (${filePath})，正在自动计算并补建基础记录...`
    )
    try {
      fileFingerprint = await calculateFileFingerprint(filePath)
      const stats = currentStats || (await fs.promises.stat(filePath))
      const { fileType: initialFileType, smartName: initialSmartName } = getEnhancedFileInfo(
        path.basename(filePath),
        item.type,
        filePath,
        null
      )
      upsertGpuFallbackFingerprintRecords({
        db,
        fileFingerprint,
        initialSmartName,
        initialFileType,
        stats,
        currentWorkspaceId,
        filePath,
        ignoreRules: host.getCachedIgnoreRules()
      })
    } catch (fpErr: any) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] GPU 阶段自动计算指纹失败，平滑回退至 CPU 阶段提取: ${fpErr.message}`
      )
      await host.processFileRecursive(item, signal, 'cpu', true)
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

  const existingBasicData = getExistingBasicData(db, fileFingerprint, currentWorkspaceId, filePath)
  const enhancedInfo = getEnhancedFileInfo(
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

  // 回捞 Stage 2 存量标签并恢复感知信号（仅 fact/fused/visual 注入 groundTruthTags，绝不注入 user/ai）
  const { existingTagRows, restoredOmniPerception } = restoreGpuStage2TagContext(
    db,
    fileFingerprint,
    existingBasicData.perception || {},
    baseMetadata
  )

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
      if (row.tag_group !== 'fact' && row.tag_group !== 'fused' && row.tag_group !== 'visual') {
        continue
      }
      const rawCode = typeof row.tag_code === 'string' ? row.tag_code.trim().toLowerCase() : ''
      if (!rawCode) continue
      if (currentTags.some(t => t.code === rawCode || t.tagCode === rawCode)) continue

      const confidence = typeof row.confidence === 'number' ? row.confidence : 0.85
      let rawInput: PipelineTagInput
      if (isControlledTagCode(rawCode)) {
        rawInput = {
          kind: 'controlled',
          code: rawCode as `${ControlledTagPrefix}${string}`,
          confidence,
          viaParentCode: row.via_parent_code || undefined,
          parentCodes: row.via_parent_code ? [row.via_parent_code] : undefined,
          codePath: row.code_path || undefined,
          depth: typeof row.depth === 'number' ? row.depth : undefined,
          group: row.tag_group || 'fused'
        }
      } else if (
        rawCode.startsWith('_ext.') ||
        rawCode.startsWith('user.') ||
        rawCode.startsWith('custom.')
      ) {
        const originLabel = typeof row.tag_name === 'string' ? row.tag_name.trim() : ''
        if (!originLabel) continue
        rawInput = {
          kind: 'ext',
          code: rawCode as `${PrivateTagPrefix}${string}`,
          originLabel,
          originLocale: typeof row.origin_locale === 'string' ? row.origin_locale : 'und',
          confidence,
          viaParentCode: row.via_parent_code || undefined,
          parentCodes: row.via_parent_code ? [row.via_parent_code] : undefined,
          codePath: row.code_path || undefined,
          depth: typeof row.depth === 'number' ? row.depth : undefined,
          group: row.tag_group || 'fused'
        }
      } else {
        continue
      }

      try {
        const normalized = normalizeAndAssertPipelineTagInput(rawInput)
        currentTags.push({
          ...(normalized.kind === 'ext'
            ? { tagName: normalized.originLabel, originLocale: normalized.originLocale }
            : {}),
          confidence: normalized.confidence ?? confidence,
          tagCode: normalized.code,
          code: normalized.code,
          viaParentCode: normalized.viaParentCode,
          parentCodes: normalized.parentCodes,
          codePath: normalized.codePath,
          // 模型 B 已无 name_path 物化列：展示名置空交下游按 code_path 拆段实时译名
          namePath: '',
          depth: normalized.depth,
          group: (normalized.group as any) || 'fused'
        })
      } catch (normErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[分析队列] GPU阶段回捞存量标签未通过归一化校验 (code=${rawCode}):`,
          normErr
        )
      }
    }
    preflightContext.groundTruthTags = currentTags
  }

  baseMetadata = preflightContext.flattenedMetadata
  if (preflightContext.flattenedMetadata?.smart_name) {
    enhancedInfo.smartName = preflightContext.flattenedMetadata.smart_name
  }

  // slice-3 双层仲裁：GPU 阶段正式开始 AI 推理前，记录 Tier 1 已确认的命名作为保底
  setTier1Fallback(enhancedInfo.smartName || item.name || null)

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
  host.updateItemStatus(item.id, 'analyzing', initialGpuProgress, undefined, {
    analysisStage: initialGpuStage
  })

  let directoryContext: any = null
  let directoryContextAnchor: import('@firefly/types').DirectoryContextAnchor | null = null
  // 目录上下文在并行流水线中的唯一获取位置：此时 CPU 阶段（stage1/stage2）已结束，
  // 本处位于 AI 阶段（stage3/4）推理之前，符合「CPU 阶段不依赖目录语义」的架构约定。
  try {
    const parentDir = path.dirname(filePath)
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[目录上下文] 文件 ${item.name} 开始 AI 分析，获取直接父目录语境锚点与有效配置: ${parentDir}`
    )
    const resolvedDirCtx = await resolveEffectiveDirectoryContextForInference(parentDir, {
      filePath,
      magikaCategory: existingBasicData.category || null,
      workspaceRootPath: rootWorkspaceDir?.path,
      locale: language
    })
    directoryContext = resolvedDirCtx.effectiveConfig
    directoryContextAnchor = resolvedDirCtx.anchor
  } catch (dirCtxError) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[目录上下文] GPU阶段预获取父级目录语境锚点失败: ${filePath}`,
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

  const gpuMagikaGroup =
    typeof existingBasicData.category === 'string'
      ? existingBasicData.category
      : existingBasicData.category?.group || null
  const isVideoFile =
    gpuMagikaGroup === 'video' ||
    enhancedInfo.fileType === 'video' ||
    effectiveMimeType.startsWith('video/')

  let videoCoverPath: string | undefined
  let videoTimelineContext: string | undefined
  if (isVideoFile) {
    const videoNamingCtx = await prepareVideoNamingContext({
      db,
      fileFingerprint,
      language,
      rootWorkspaceDirPath: rootWorkspaceDir?.path,
      thumbnailRelativePath,
      groundTruthTags: preflightContext.groundTruthTags,
      prepareVisualInput:
        typeof deps.dimensionAnalyzer.prepareVisualInput === 'function'
          ? imagePath => deps.dimensionAnalyzer!.prepareVisualInput(imagePath)
          : undefined
    })
    videoCoverPath = videoNamingCtx.videoCoverPath
    videoTimelineContext = videoNamingCtx.videoTimelineContext
  }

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
        directoryContextAnchor,
        magikaCategory: existingBasicData.category || null,
        isSpeedy,
        initialStage,
        forceReanalyze: item.forceReanalyze === true,
        tagGenerationPrompt: effectiveParams.tagGenerationPrompt,
        videoCoverPath,
        videoCoverPrechecked: isVideoFile,
        videoTimelineContext
      },
      host.updateItemStatus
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
        directoryContextAnchor,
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
        },
        qualityScorePrompt: effectiveParams.qualityScorePrompt,
        tagGenerationPrompt: effectiveParams.tagGenerationPrompt,
        signal,
        videoCoverPath,
        videoCoverPrechecked: isVideoFile,
        videoTimelineContext
      },
      host.updateItemStatus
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

  host.updateItemStatus(item.id, 'analyzing', 98)

  // AI 智能名占位符模板回吐防护（缺陷实证 2026-10-20：.lnk 文件被端侧模型
  // 按提示词「【形态】主体」模板逐字命名为"[形态]主体(n)"）。
  // 本地 AI 链路历史未过 cleanSmartName 失败检测（云端 save-cloud-result 一直有），
  // 此处统一补齐：命中失败特征（[领域]/【形态】/主体(n) 等）即视为 AI 未产出
  // 可用核心名，回落机器命名或原文件名，coreNameSource 同步降级保证口径真实。
  const originalStemName = path.basename(filePath, path.extname(filePath))
  const { coreSmartName, finalSmartName, origExt, coreNameSource } = resolveArbitratedSmartName({
    filePath,
    aiSmartName: dimResult?.smartName,
    content: fileInfo.content,
    fallback5WName: enhancedInfo.smartName,
    hasValid5W: Boolean(enhancedInfo.smartName) && enhancedInfo.smartName !== originalStemName
  })
  if (!processResult.author && baseMetadata?.author) {
    processResult.author = baseMetadata.author
  }
  // 持久化 raw_smart_name（保留原始未经模板包裹、无扩展名的 AI 核心名称）——落 files.raw_smart_name 列
  ;(processResult as any).rawSmartName = coreSmartName

  // 本次 AI 阶段实际达成的阶段：quick_name 完成维度与智能命名（stage 3），full 额外完成质量评分（stage 4）。
  // 取与已有阶段（initialStage）的较大值，避免「曾以更高模式分析过、之后切到较低模式重跑」时把阶段回退。
  const gpuCompletionStage = resolveAchievedStage(getAiTargetStage(analysisMode), initialStage)
  const isImageFile =
    gpuMagikaGroup === 'image' ||
    enhancedInfo.fileType === 'image' ||
    isCategory(filePath, FileCategory.IMAGE)
  const hasThumbnail = Boolean(thumbnailRelativePath)
  const isThumbnailVisualFile =
    !isImageFile && !isVideoFile && isThumbnailVisualAnalysisCapable(filePath) && hasThumbnail
  const isVisualTrackable = (isImageFile && hasThumbnail) || isThumbnailVisualFile
  const hasVisualOutput =
    isVisualTrackable &&
    Boolean(
      (typeof processResult.multimodalContent === 'string' &&
        processResult.multimodalContent.trim().length > 0) ||
      (Array.isArray(dimResult?.tags) && dimResult.tags.length > 0)
    )
  const isVisualRunValid =
    analysisMode !== 'quick_name' && !ctx.signal?.aborted && !(dimResult as any)?.error
  const prevApplied =
    (processResult as any).appliedCapabilities &&
    typeof (processResult as any).appliedCapabilities === 'object'
      ? (processResult as any).appliedCapabilities
      : {}
  ;(processResult as any).effectiveAnalysisMode = analysisMode
  ;(processResult as any).appliedCapabilities = {
    ...prevApplied,
    analysisStage: gpuCompletionStage,
    ...(isVisualTrackable
      ? { visualTagsApplied: isVisualRunValid && hasVisualOutput }
      : isImageFile
        ? { visualTagsApplied: false }
        : {})
  }
  if (isVisualTrackable && isVisualRunValid && !hasVisualOutput) {
    const prevAttempted =
      (processResult as any).attemptedEmpty &&
      typeof (processResult as any).attemptedEmpty === 'object'
        ? (processResult as any).attemptedEmpty
        : {}
    ;(processResult as any).attemptedEmpty = {
      ...prevAttempted,
      fileFingerprint,
      visualEmpty: true,
      visualEmptyFp: computeVisualCapabilityFingerprint(workspaceCtx.effectiveConfig)
    }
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
    host.collectAnalysisStats,
    false,
    dimResult?.groupingReason,
    dimResult?.groupingConfidence,
    undefined, // markitdownBenchmark
    gpuCompletionStage,
    cpuSkipped,
    undefined, // stage1Benchmark
    coreNameSource,
    null,
    (id, status, progress, err) => host.updateItemStatus(id, status, progress, err)
  )

  const existingMagikaGroup =
    typeof existingBasicData.category === 'string'
      ? existingBasicData.category
      : existingBasicData.category?.group || null

  const gpuRetagEpoch = bumpRetagEpoch(db, fileFingerprint)
  const validateGpuRetagEpoch = () => validateRetagEpochStrict(db, fileFingerprint, gpuRetagEpoch)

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
      resolveControlledCode: (lemma: string) => databaseService.findTagCodeByLemma(lemma)?.tagCode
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
  await applyEffectiveNamingTemplatePostReconciliation({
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
    finalMergedStats = await host.collectAnalysisStats(timer, effectiveParams.analysisMode)
  }

  timer.printSummary()
  host.updateItemStatus(item.id, 'completed', 100, undefined, {
    analysisStats: finalMergedStats
  })
  return
}
