/**
 * Wave 3b 主进程轻量胶水（<1ms CPU，零同步大 SQLite 写）
 *
 * 职责：
 * 1. 接收薄 Worker（worker_threads）通过 Transferable 零拷贝回传的 PerceptionRawArtifact；
 * 2. 可选执行异步受控词回源（preResolveControlledCandidates）与内存标签对账，生成标准 TagRelationWriteItem[]；
 * 3. 按当前分析模式（simple / quick_name / full）组装不可变 AnalysisWriteSet 投递给 AnalysisDbWriterProcess：
 *    - simple：markAnalyzed = true，queueUpdate.status = 'completed'；
 *    - quick_name / full：markAnalyzed = false，queueUpdate.status = 'pending'（交接 GPU 消费者接力 Stage 3/4）。
 */

import { LogCategory, logger } from '@firefly/shared'
import type { AnalysisWriteSet, PerceptionRawArtifact, TagRelationWriteItem } from './protocol'

export type ThinWorkerTagReconciler = (
  artifact: PerceptionRawArtifact
) => Promise<TagRelationWriteItem[]> | TagRelationWriteItem[]

export interface ThinWorkerGlueDeps {
  /** 可选异步受控词回源与标签对账器（缺省走内置规范化回退，严禁在胶水中执行同步大 SQLite 写） */
  reconcileTags?: ThinWorkerTagReconciler
}

/** 将薄 Worker 原始候选列表归一化为带完整 codePath 的 TagRelationWriteItem[] */
export function normalizeRawTagCandidates(
  candidates: PerceptionRawArtifact['rawTagCandidates']
): TagRelationWriteItem[] {
  if (!candidates || candidates.length === 0) return []
  const dedup = new Map<string, TagRelationWriteItem>()
  for (const cand of candidates) {
    const codePath = cand.codePath?.trim()
    const tagCode = cand.tagCode?.trim()
    if (!codePath || !tagCode) continue
    const viaParentCode = cand.viaParentCode?.trim() ?? ''
    const key = `${tagCode}::${viaParentCode}`
    if (dedup.has(key)) continue
    dedup.set(key, {
      tagCode,
      viaParentCode,
      codePath,
      tagGroup: cand.tagGroup ?? 'fact',
      confidence: typeof cand.confidence === 'number' ? cand.confidence : 0.85,
      source: cand.source ?? 'rule',
      meta: JSON.stringify({ name: cand.name })
    })
  }
  return Array.from(dedup.values())
}

/**
 * 将 PerceptionRawArtifact 组装为标准 AnalysisWriteSet（纯内存 + 异步受控词回源，无同步重 SQLite 写）
 */
export async function buildWriteSetFromPerceptionRaw(
  artifact: PerceptionRawArtifact,
  deps?: ThinWorkerGlueDeps
): Promise<AnalysisWriteSet> {
  let tagRelations: TagRelationWriteItem[] = []
  if (deps?.reconcileTags) {
    try {
      tagRelations = await deps.reconcileTags(artifact)
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[ThinWorkerGlue] 受控词回源/标签对账失败，降级使用原始候选 (queueId=${artifact.queueId}):`,
        err
      )
      tagRelations = normalizeRawTagCandidates(artifact.rawTagCandidates)
    }
  } else {
    tagRelations = normalizeRawTagCandidates(artifact.rawTagCandidates)
  }

  const mode = artifact.analysisMode ?? 'simple'
  const isSimpleTerminal = mode === 'simple'
  const contentMeta: Record<string, unknown> = {}
  if (artifact.perception) {
    contentMeta.perception = artifact.perception
  }

  const perceiveDurationMs = artifact.perceiveDurationMs ?? 0
  const analysisStats = JSON.stringify({
    analysis_stage: 2,
    analysisStage: 2,
    stage2ThinWorker: true,
    perceiveDurationMs,
    performance: {
      fresh: {
        accelerator: 'cpu',
        durationMs: perceiveDurationMs,
        phases: {}
      }
    }
  })

  const hasAnyContent = Boolean(
    artifact.compressedFields.contentBlob ||
    artifact.compressedFields.multimodalContentBlob ||
    artifact.compressedFields.ocrBlob ||
    artifact.compressedFields.lrcBlob ||
    artifact.compressedFields.asrBlob ||
    artifact.compressedFields.exifBlob ||
    artifact.plainFields.content ||
    artifact.plainFields.multimodalContent ||
    artifact.plainFields.ocr ||
    artifact.plainFields.lrc ||
    artifact.plainFields.asr ||
    artifact.perception
  )

  const writeSet: AnalysisWriteSet = {
    queueId: artifact.queueId,
    guard: artifact.guard,
    fileFingerprint: artifact.fileFingerprint,
    workspaceFileId: artifact.workspaceFileId,
    physicalPath: artifact.physicalPath,
    fileName: artifact.fileName,
    markAnalyzed: isSimpleTerminal,
    thumbnailPath: artifact.thumbnailPath,
    machineSmartName: isSimpleTerminal ? artifact.machineSmartName : undefined,
    videoSeg0Upsert: artifact.videoSeg0Upsert,
    filesUpdate: {
      description: artifact.description ?? null,
      size: artifact.guard.size,
      extension: artifact.extension,
      fileGroup: artifact.fileGroup ?? null,
      author: artifact.author ?? null,
      language: artifact.language ?? null,
      meta: artifact.metadata ? JSON.stringify(artifact.metadata) : '{}'
    },
    fileContents: hasAnyContent
      ? {
          contentBlob: artifact.compressedFields.contentBlob ?? null,
          multimodalContentBlob: artifact.compressedFields.multimodalContentBlob ?? null,
          ocrBlob: artifact.compressedFields.ocrBlob ?? null,
          lrcBlob: artifact.compressedFields.lrcBlob ?? null,
          asrBlob: artifact.compressedFields.asrBlob ?? null,
          exifBlob: artifact.compressedFields.exifBlob ?? null,
          plainContent: artifact.plainFields.content,
          plainMultimodalContent: artifact.plainFields.multimodalContent,
          plainOcr: artifact.plainFields.ocr,
          plainLrc: artifact.plainFields.lrc,
          plainAsr: artifact.plainFields.asr,
          analysisStats,
          meta: JSON.stringify(contentMeta)
        }
      : {
          analysisStats,
          meta: JSON.stringify(contentMeta)
        },
    tagRelations,
    tagClearPolicy: {
      clearTagGroups: ['fact', 'fused', 'visual']
    },
    queueUpdate: isSimpleTerminal
      ? {
          status: 'completed',
          analysisStage: 2,
          progress: 100,
          endTime: new Date().toISOString()
        }
      : {
          status: 'pending',
          analysisStage: 2,
          progress: 50
        },
    canonicalVectorWakeup: Boolean(
      artifact.plainFields.content ||
      artifact.plainFields.ocr ||
      artifact.plainFields.asr ||
      tagRelations.length > 0
    )
  }

  return Object.freeze(writeSet)
}
