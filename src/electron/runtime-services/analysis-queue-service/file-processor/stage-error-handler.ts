import type { AnalysisQueueItem } from '@firefly/types'
import { FileCategory, LogCategory, getFileCategory, logger } from '@firefly/shared'
import { t } from '@app/languages'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { databaseService } from '../../database/database-service'
import { modularResourceService } from '../../system/modular-resource-service'
import { OmniPerceptionHttpError } from '../../system/omni-service/types'
import { visualTaggerCoordinator } from '../visual-tagger-coordinator'
import {
  classifyAnalysisError,
  classifyInputRejected422Reason,
  classifyVisualPerceptionError,
  isTransientInfraError
} from './analysis-error-classifier'
import { solidifyCanonicalForTerminal } from '../canonical-text-service'
import type { CpuPhaseOutcome, FileProcessorHost } from './stage-shared'

/** 进程内 422 损坏媒体熔断写入去重集（key=`${fp}:${modality}:${analyzerVer}`） */
const corruptMediaMarkedInProcess = new Set<string>()
const CORRUPT_MEDIA_DEDUP_MAX = 4096

/** 手动重分析或测试清理时移除进程内 per-fp 去重记录 */
export function clearCorruptMediaMarkedCache(fileFingerprint?: string): void {
  if (!fileFingerprint) {
    corruptMediaMarkedInProcess.clear()
    return
  }
  const prefix = `${fileFingerprint}:`
  for (const key of corruptMediaMarkedInProcess) {
    if (key.startsWith(prefix)) {
      corruptMediaMarkedInProcess.delete(key)
    }
  }
}

function resolveCorruptMediaModality(
  filePath: string | null,
  fileName: string
): 'video' | 'audio' | null {
  const category = getFileCategory(filePath || fileName)
  if (category === FileCategory.VIDEO) return 'video'
  if (category === FileCategory.AUDIO) return 'audio'
  return null
}

export async function handleProcessFileError(params: {
  error: any
  item: AnalysisQueueItem
  phase: 'cpu' | 'gpu' | 'all'
  filePath: string | null
  currentWorkspaceId: number | null | undefined
  tier1FallbackName: string | null
  host: FileProcessorHost
}): Promise<CpuPhaseOutcome | void> {
  const { error, item, phase, filePath, currentWorkspaceId, tier1FallbackName, host } = params
  const isAbort = error && (error.name === 'AbortError' || error.message === 'Aborted')
  if (isAbort) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 分析任务被中止，恢复状态为 pending: ${item.name}`
    )
    host.updateItemStatus(item.id, 'pending', 0)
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
      const { resolveTargetProfileAndDim, CORRUPT_MEDIA_ANALYZER_VERSION } =
        await import('./stage-reuse-planner')
      const { profile } = resolveTargetProfileAndDim()
      const { encoderId, resourceId } = (
        await import('../visual-tagger-coordinator')
      ).resolveActiveVisualEncoderAndResource({
        embeddingProfile: profile,
        language: cfg.getValue<string>('DEFAULT_LANGUAGE'),
        encoderIdHint: error instanceof OmniPerceptionHttpError ? error.encoderId : undefined
      })
      const fp = filePath ? databaseService.getFileFingerprintByPath(filePath) : null
      if (visualDecision.kind === 'input_rejected_422') {
        const rejectReason = classifyInputRejected422Reason({
          filePath,
          fileName: item.name,
          error
        })
        const plainErrMsg =
          rejectReason === 'unsupported_format'
            ? t('暂不支持该文件格式，无法完成画面识别')
            : t('文件格式暂不支持或已损坏，无法完成画面识别')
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
          // S6.1 损坏媒体分模态 422 原子熔断（锚定 file_contents.analysis_stats，进程内 per-fp 去重）
          const modality = resolveCorruptMediaModality(filePath, item.name)
          if (modality) {
            const dedupKey = `${fp}:${modality}:${CORRUPT_MEDIA_ANALYZER_VERSION}`
            if (!corruptMediaMarkedInProcess.has(dedupKey)) {
              try {
                const updated = databaseService.markCorruptInputAttemptedEmpty(
                  fp,
                  modality,
                  CORRUPT_MEDIA_ANALYZER_VERSION
                )
                if (updated) {
                  if (corruptMediaMarkedInProcess.size >= CORRUPT_MEDIA_DEDUP_MAX) {
                    const oldest = corruptMediaMarkedInProcess.values().next().value
                    if (oldest !== undefined) {
                      corruptMediaMarkedInProcess.delete(oldest)
                    }
                  }
                  corruptMediaMarkedInProcess.add(dedupKey)
                }
              } catch (markErr) {
                logger.warn(
                  LogCategory.ANALYSIS_QUEUE,
                  `[分析队列] 写入损坏媒体 422 熔断标记失败 (fp=${fp}, modality=${modality}):`,
                  markErr
                )
              }
            }
          }
        }
        host.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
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
        host.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }

      if (visualDecision.kind === 'reconcile_409') {
        const catalogMeta = (await import('@firefly/shared')).BUILTIN_PLUGIN_CATALOG_META[
          resourceId
        ]
        const expectedFingerprint =
          catalogMeta?.visualVocabMeta?.matrixSha256 || catalogMeta?.expectedSha256 || resourceId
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
            includeNeedsAppUpdate: Boolean(obs.appVersionChanged || obs.previousGeneration === 0)
          })
          host.updateItemStatus(item.id, 'pending', 0)
          return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
        }
        if (reconcileRes.outcome === 'pending_reconcile') {
          host.updateItemStatus(item.id, 'pending', 0)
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
        host.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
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
        host.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
        return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }

      if (visualDecision.kind === 'inference_bounded_retry') {
        const nextRetries = databaseService.incrementQueueRetryCount(item.id)
        ;(item as any).retryCount = nextRetries
        if (nextRetries <= visualDecision.maxRetries) {
          host.updateItemStatus(item.id, 'pending', 0)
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
        host.updateItemStatus(item.id, 'failed', 100, plainErrMsg)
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
      const tier1Fingerprint = filePath ? databaseService.getFileFingerprintByPath(filePath) : null
      await solidifyCanonicalForTerminal('tier1_fallback', tier1Fingerprint ?? '')
      host.updateItemStatus(item.id, 'completed', 100, undefined, {
        analysisStage: 2
      })
      return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
    }

    host.updateItemStatus(item.id, 'failed', 100, errorMsg, { isTimeout })
    return phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
  }
}
