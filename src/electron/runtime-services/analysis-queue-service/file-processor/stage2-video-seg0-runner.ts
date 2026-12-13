import {
  DEFAULT_VIDEO_QUOTA_MAX,
  LogCategory,
  logger,
  computeVideoVisualParamsHash,
  isVideoSegmentReusable,
  resolveVideoDurationSec,
  computeFreeVideoAnalyzeCapSec,
  buildVideoSegmentWindows
} from '@firefly/shared'
import { isAiStageEnabled } from '../../../config/analysis-mode'
import { processReaper } from '../../../main/process-reaper'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { engineBridgeService } from '../../engine-bridge'
import { databaseService } from '../../database/database-service'
import { moduleHibernationCoordinator } from '../../hibernation/module-hibernation-coordinator'
import { modularResourceService } from '../../system/modular-resource-service'
import { resolveAnalysisTimeoutBudget } from '../../system/analysis-timeout-policy'
import { omniService } from '../../system/omni-service'
import { omniClient } from '../../../services/omni-client'
import { anydocService, type AnydocResult } from '../../system/anydoc-service'
import { OmniPerceptionHttpError } from '../../system/omni-service/types'
import {
  runVideoPerceiveWithDegradedRetry,
  serializeVideoDegradedMetadata,
  type VideoDegradedRecord
} from './video-degraded-state-machine'
import { cleanupOrphanedVideoChunksDiff, isDegenerateBlankMeta } from './omni-vector-persistence'
import type { CpuPhaseOutcome, FileProcessorHost, Stage1Artifact } from './stage-shared'
import { getExistingBasicData } from './stage-persistence-helpers'

export type Stage2VideoPerceiveOutcome =
  | { readonly kind: 'terminal'; readonly cpuOutcome?: CpuPhaseOutcome }
  | {
      readonly kind: 'continue'
      readonly anydocResult: AnydocResult
      readonly anydocDurationMs: number
      readonly seg0ChunksReplaced: boolean
      readonly canSkipContentExtraction: boolean
    }

export interface Skip5wSynthesisInput {
  analysisMode?: string | null
  aiServiceMode?: string | null
  hasInstalledEngines?: boolean | null
  isCrashHealExhausted?: boolean
}

/**
 * 判定 Stage 2 调用 Omni `/api/perceive` 时是否允许跳过 CPU 合成（`skip_5w_synthesis`）。
 *
 * 只有同时满足以下条件才返回 `true`：
 * 1. 当前分析模式启用了 Stage 3 生成式 AI（`quick_name` / `full`）；
 * 2. 生成式 AI 服务模式未被禁用（非 `disabled` / `none`）；
 * 3. 若为本地外置引擎模式（`local`），引擎已安装且未进入崩溃自愈耗尽离线态。
 */
export function shouldSkip5wSynthesis(input: Skip5wSynthesisInput): boolean {
  if (!isAiStageEnabled(input.analysisMode as any)) {
    return false
  }
  const svcMode = (input.aiServiceMode ?? 'local').trim().toLowerCase()
  if (svcMode === 'disabled' || svcMode === 'none' || svcMode === 'off') {
    return false
  }
  if (svcMode === 'local') {
    if (input.hasInstalledEngines === false || input.isCrashHealExhausted) {
      return false
    }
  }
  return true
}

export async function runStage2VideoAndPerceive(params: {
  stage1: Stage1Artifact
  host: FileProcessorHost
  isAudioOrVideo: boolean
  isVideo: boolean
  isFreeUser: boolean
  existingThumbCheck: { exists: boolean; relativePath: string; absolutePath: string }
  pushVideoProgress: (pct: number, slices?: { done: number; total: number }) => void
}): Promise<Stage2VideoPerceiveOutcome> {
  const {
    stage1,
    host,
    isAudioOrVideo,
    isVideo,
    isFreeUser,
    existingThumbCheck,
    pushVideoProgress
  } = params
  const {
    item,
    phase,
    signal,
    filePath,
    currentWorkspaceId,
    db,
    language,
    fileFingerprint,
    isLocallyAnalyzed,
    existingBasicData,
    isImage,
    workspaceCtx
  } = stage1
  const effectiveParams = workspaceCtx.effectiveConfig.effectiveParams
  const capabilities = workspaceCtx.effectiveConfig.capabilities
  const {
    reuseBasicAnalysisData,
    videoAsrDurationSec,
    audioAnalysisDurationSec,
    videoSoftTokenBudget: effectiveVideoSoftTokenBudget,
    videoFrameQuotaMax: effectiveVideoFrameQuotaMax,
    videoCutSensitivity: effectiveVideoCutSensitivity
  } = effectiveParams
  const videoSoftTokenBudget = isVideo ? effectiveVideoSoftTokenBudget : undefined
  const videoFrameIntervalSeconds = undefined
  let videoCreepTimer: ReturnType<typeof setInterval> | null = null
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

  const videoFrameQuotaMax = isVideo ? effectiveVideoFrameQuotaMax : DEFAULT_VIDEO_QUOTA_MAX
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
      ? getExistingBasicData(db, fileFingerprint, currentWorkspaceId, filePath)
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
            host.setFileAsrLease(moduleHibernationCoordinator.acquireAsrActiveLease())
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
        // [V11-01 + ADR-0081] 仅当分析模式启用 AI 阶段且当前生成式 AI 运行态可用时才跳过 CPU 合成；
        // 若高级 AI 引擎已禁用、未安装或崩溃自愈耗尽，必须保留 skip5wSynthesis = false，
        // 避免 Stage 2 跳过合成 + Stage 3 降级 tier1_fallback 导致智能名与描述双空。
        skip5wSynthesis: shouldSkip5wSynthesis({
          analysisMode: effectiveParams.analysisMode,
          aiServiceMode: ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE'),
          hasInstalledEngines: engineBridgeService?.hasInstalledEngines,
          isCrashHealExhausted: Boolean(engineBridgeService?.isCrashHealExhaustedAndOffline?.())
        }),
        skipContentExtraction: canSkipContentExtraction ? true : undefined,
        preExtractedContent:
          canSkipContentExtraction && !isImage && !isAudioOrVideo
            ? existingBasicData.content
            : undefined,
        preExtractedOcr: canSkipContentExtraction && isImage ? existingBasicData.ocr : undefined,
        preExtractedAsr:
          canSkipContentExtraction && isAudioOrVideo ? existingBasicData.asr : undefined,
        signal
      }

      let seg0DegradedRecord: VideoDegradedRecord | null = null
      if (processReaper.isQuittingState()) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[Omni/anydoc] 应用正在退出，提前终止 Stage 2 避免误清切片或写失败态: ${filePath}`
        )
        return { kind: 'terminal' }
      } else if (isVideo && capabilities.videoVisualAnalysisEnabled) {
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
              .catch((err: any): AnydocResult => {
                if (processReaper.isQuittingState()) {
                  logger.debug(
                    LogCategory.ANALYSIS_QUEUE,
                    `[Omni/anydoc] 退出期忽略 0号切片提取中断: ${err?.message ?? err}`
                  )
                  return { content: '', assets: [], metadata: undefined, benchmark: undefined }
                }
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
        anydocResult = await anydocService.perceive(filePath, perceiveOptions).catch((err: any) => {
          if (processReaper.isQuittingState()) {
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[Omni/anydoc] 退出期忽略 0号切片提取中断: ${err?.message ?? err}`
            )
            return { content: '', assets: [], metadata: undefined, benchmark: undefined }
          }
          if (err instanceof OmniPerceptionHttpError) {
            throw err
          }
          logger.warn(LogCategory.ANALYSIS_QUEUE, `[Omni/anydoc] 0号切片提取失败: ${err.message}`)
          return { content: '', assets: [], metadata: undefined, benchmark: undefined }
        })
      }

      if (processReaper.isQuittingState()) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[Omni/anydoc] 应用在感知在途期间进入退出态，静默终止 Stage 2 避免清切片或误标失败: ${filePath}`
        )
        return { kind: 'terminal' }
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
        host.updateItemStatus(item.id, 'failed', 100, seg0DegradedRecord.userMessage, {
          analysisStatus: 'analysis_degraded',
          degradedMetadata: {
            perceive_timeout_sec: seg0DegradedRecord.perceive_timeout_sec,
            asr_est_sec: seg0DegradedRecord.asr_est_sec,
            degraded_reason: seg0DegradedRecord.degraded_reason
          }
        })
        return {
          kind: 'terminal',
          cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
        }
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
          // 排除 degenerate_blank 全黑占位片，确保同 chunk_index 从真向量变为全黑占位时旧 zvec 向量被差集删净
          const newChunkIndices = seg0Chunks
            .filter((c: any) => !isDegenerateBlankMeta(c.meta))
            .map((c: any) => c.chunk_index ?? c.chunkIndex ?? 0)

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
              seg0Chunks.map((c: any) => ({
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
      // 与 seg_0 完成态口径对齐：当 /api/perceive 返回的 metadata 缺时长时，回退免费版前置探针 preProbedDuration，
      // 防止免费用户分析完前 60% 后因 probedDuration=0 跳过 seg_1..seg_N 登记而从「待补分析文件」列表彻底消失
      const probedDuration = resolveVideoDurationSec(anydocResult.metadata) || preProbedDuration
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
          host.updateItemStatus(item.id, 'failed', 100, '视频时长超出24小时物理上限')
          return {
            kind: 'terminal',
            cpuOutcome:
              phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
          }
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
          } else if (!seg0Completed && (existingSeg.status !== 'completed' || boundaryChanged)) {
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

        // Spec §2.2：首段快速分析封顶 (98%)，剩余 k >= 1 切片交由 VideoSegmentBackfillWorker 空闲补全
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

  return {
    kind: 'continue',
    anydocResult,
    anydocDurationMs,
    seg0ChunksReplaced,
    canSkipContentExtraction
  }
}
