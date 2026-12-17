import path from 'node:path'
import type { SmartNameSource } from '@firefly/types'
import {
  LogCategory,
  logger,
  applyMarkitdownBenchmark,
  cleanSmartName,
  isSmartNameCopied
} from '@firefly/shared'
import { hasSubstantiveContent } from '@firefly/core-engine'
import { executeProTagReconciliation } from '@pro'
import { databaseService } from '../../database/database-service'
import { omniClient } from '../../../services/omni-client'
import { queueFtsSync } from '../fts-sync-hooks'
import { solidifyCanonicalForTerminal } from '../canonical-text-service'
import { bumpRetagEpoch, validateRetagEpochStrict } from './stage-reuse-planner'
import { processLocalAnalysis } from './process-local-analysis'
import { processQuickNameAnalysis } from './process-quick-name-analysis'
import { saveLocalAnalysisResult } from './save-local-cache-result'
import { resolveFileDescription } from './resolve-file-description'
import { tagErrorPhase } from './analysis-error-classifier'
import { preResolveAndReconcileTags } from './pre-resolve-candidates'
import {
  type FileProcessorHost,
  type Stage1Artifact,
  type Stage2Artifact,
  resolveRetagMediaKind,
  createRetagCompletedHandler,
  buildAppliedCapabilities
} from './stage-shared'
import {
  resolveEffectiveDirectoryContextForInference,
  applyEffectiveNamingTemplatePostReconciliation
} from './stage-persistence-helpers'
import { prepareVideoNamingContext } from './video-timeline-context'

export { runStage3GpuPhase } from './stage3-gpu-runner'

/**
 * 统一智能命名仲裁（GPU 复用分支与串行 AI 分支共享）：
 * 过滤占位符模板回吐、拦截大模型照抄原名并回落 CPU 5W 机械名，保证 coreNameSource 口径真实。
 */
export function resolveArbitratedSmartName(params: {
  filePath: string
  aiSmartName?: string
  content?: string
  fallback5WName?: string
  hasValid5W: boolean
}): {
  coreSmartName: string
  finalSmartName: string
  origExt: string
  coreNameSource: SmartNameSource | null
} {
  const { filePath, aiSmartName, content, fallback5WName, hasValid5W } = params
  const originalStemName = path.basename(filePath, path.extname(filePath))
  const aiSmartNameCleaned = aiSmartName
    ? cleanSmartName(aiSmartName, path.basename(filePath))
        .replace(/\.[a-zA-Z0-9]{1,10}$/i, '')
        .trim()
    : ''
  const hasUsableAiSmartName =
    Boolean(aiSmartNameCleaned) && aiSmartNameCleaned !== originalStemName
  const hasSubstantive = hasSubstantiveContent(content || '')
  const isCopied = isSmartNameCopied(aiSmartNameCleaned, originalStemName)

  let rawCoreSmartName = ''
  let coreNameSource: SmartNameSource | null = null

  if (!isCopied && hasUsableAiSmartName) {
    rawCoreSmartName = aiSmartNameCleaned
    coreNameSource = 'ai'
  } else if (hasSubstantive && hasValid5W && fallback5WName) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      '[智能命名仲裁] 检测到大模型偷懒照抄原名，回落采纳 CPU 5W 机械名',
      { aiSmartNameCleaned, originalStemName, fallback5W: fallback5WName }
    )
    rawCoreSmartName = fallback5WName
    coreNameSource = 'machine'
  } else if (aiSmartNameCleaned) {
    rawCoreSmartName = aiSmartNameCleaned
    coreNameSource = isCopied ? null : 'ai'
  } else if (hasValid5W && fallback5WName) {
    rawCoreSmartName = fallback5WName
    coreNameSource = 'machine'
  } else {
    rawCoreSmartName = originalStemName
    coreNameSource = null
  }

  const origExt = path.extname(filePath).replace(/^\./, '')
  let coreSmartName = rawCoreSmartName
  if (coreSmartName) {
    if (origExt) {
      coreSmartName = coreSmartName.replace(new RegExp(`\\.${origExt}$`, 'i'), '')
    }
    coreSmartName = coreSmartName.replace(/\.[a-zA-Z0-9]{1,10}$/i, '').trim()
  }
  if (!coreSmartName) {
    coreSmartName = originalStemName
  }

  const dotExt = origExt.startsWith('.') ? origExt : origExt ? `.${origExt}` : ''
  const finalSmartName =
    dotExt && !coreSmartName.toLowerCase().endsWith(dotExt.toLowerCase())
      ? `${coreSmartName}${dotExt}`
      : coreSmartName

  return { coreSmartName, finalSmartName, origExt, coreNameSource }
}

export async function runStage3SerialAiPhase(params: {
  stage1: Stage1Artifact
  stage2: Stage2Artifact
  activeLrc: string | null
  host: FileProcessorHost
}): Promise<void> {
  const { stage1, stage2, activeLrc, host } = params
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
    rootWorkspaceDir,
    isSpeedy,
    language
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
    isVideo,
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
  const deps = host.getDependencies()
  const effectiveParams = workspaceCtx.effectiveConfig.effectiveParams
  const capabilities = workspaceCtx.effectiveConfig.capabilities
  let directoryContext: any = null
  let directoryContextAnchor: import('@firefly/types').DirectoryContextAnchor | null = null

  // ========== 目录上下文与语境锚点获取（CPU 阶段已结束，AI 阶段尚未开始） ==========
  // ADR-0086：彻底移除前置同步 LLM 目录分析，改以直接父目录同 file_group 语境锚点 + 生效规则现拼
  try {
    const parentDir = path.dirname(filePath)
    const resolvedDirCtx = await resolveEffectiveDirectoryContextForInference(parentDir, {
      filePath,
      magikaCategory,
      workspaceRootPath: rootWorkspaceDir?.path,
      locale: language
    })
    directoryContext = resolvedDirCtx.effectiveConfig
    directoryContextAnchor = resolvedDirCtx.anchor
    if (directoryContext || directoryContextAnchor) {
      logger.debug(LogCategory.ANALYSIS_QUEUE, `[目录上下文] 预获取目录语境锚点成功: ${parentDir}`)
    }
  } catch (dirCtxError) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[目录上下文] 预获取目录语境锚点失败（不影响文件分析）: ${filePath}`,
      dirCtxError
    )
  }

  // ========== AI 分析（full 完整模式 / quick_name 快速命名模式） ==========
  let processResult: any
  let dimResult: any

  let videoCoverPath: string | undefined
  let videoTimelineContext: string | undefined
  if (isVideo) {
    const videoNamingCtx = await prepareVideoNamingContext({
      db,
      fileFingerprint,
      language,
      rootWorkspaceDirPath: rootWorkspaceDir?.path,
      thumbnailRelativePath: thumbnailRelativePath || undefined,
      groundTruthTags: preflightContext.groundTruthTags,
      prepareVisualInput:
        typeof deps.dimensionAnalyzer?.prepareVisualInput === 'function'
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
      thumbnailRelativePath || undefined,
      rootWorkspaceDir.path,
      timer,
      deps,
      {
        language,
        directoryContext,
        directoryContextAnchor,
        magikaCategory,
        isSpeedy,
        initialStage,
        forceReanalyze: item.forceReanalyze === true,
        lrc: activeLrc,
        tagGenerationPrompt: effectiveParams.tagGenerationPrompt,
        videoCoverPath,
        videoCoverPrechecked: isVideo,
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
      thumbnailRelativePath || undefined,
      rootWorkspaceDir.path,
      timer,
      deps,
      {
        language,
        directoryContext,
        directoryContextAnchor,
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
        },
        qualityScorePrompt: effectiveParams.qualityScorePrompt,
        tagGenerationPrompt: effectiveParams.tagGenerationPrompt,
        signal,
        videoCoverPath,
        videoCoverPrechecked: isVideo,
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

  host.updateItemStatus(item.id, 'analyzing', 98)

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
    host.collectAnalysisStats,
    false,
    dimResult?.groupingReason,
    dimResult?.groupingConfidence,
    markitdownBenchmark,
    serialCompletionStage,
    cpuSkipped,
    stage1Benchmark,
    finalTargetSmartNameSource,
    null,
    (id, status, progress, err) => host.updateItemStatus(id, status, progress, err)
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

  // 串行分支补齐：在标签仲裁完成后统一执行命名模板后处理渲染，与并行 GPU 分支同口径
  await applyEffectiveNamingTemplatePostReconciliation({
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
    const analysisStats = await host.collectAnalysisStats(timer, effectiveParams.analysisMode)
    finalMergedStats = applyMarkitdownBenchmark(analysisStats, markitdownBenchmark, stage1Benchmark)
  }

  timer.printSummary()

  host.updateItemStatus(item.id, 'completed', 100, undefined, {
    analysisStats: finalMergedStats,
    analysisStage: 4
  })
}
