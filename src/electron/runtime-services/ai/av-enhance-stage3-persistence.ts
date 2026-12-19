/**
 * WeMM Stage 3 受控出场落库适配器（Spec v1.7.2 FINAL LOCKED · 终裁 1A + 2B）
 *
 * 职责：
 * - 将 `processStage3SummaryEgress` 产出的已准入受控/扩展标签（`NormalizedPipelineTagInput[]`）
 *   复用既有 `TagReconciliationArbiter.reconcileAndSaveNormalized` 增量写入标签体系，绝不重复造轮子；
 * - 终裁 2B：严禁向 `files.description` 或 `file_contents.content` 写入任何 Stage 3 派生文本，
 *   从根源确保云同步载荷 100% 零 Stage 3 派生内容；
 * - 终裁 1A：永久保留全局 `file_contents.asr` 原有 Stage 1 30s 数据不物理清退；
 * - 在同一事务内从 `video_av_enhancements` 直读 `stage3_summary_json`，经 `normalizeStage3Segments`
 *   同步写入本地派生分段索引 `video_av_segment_index`（由外部内容 FTS5 触发器原子维护倒排）。
 */

import type { Database } from 'better-sqlite3'
import { logger, LogCategory } from '@firefly/shared'
import { TagReconciliationArbiter } from '@firefly/core-engine'
import type { Stage3ControlledEgressResult } from '@firefly/core-engine/av-enhance/wemm-stage3-egress'
import { normalizeStage3Segments, replaceStage3SegmentIndex } from './stage3-segment-index'

export interface PersistStage3EgressParams {
  db: Database
  workspaceId: string
  fileFingerprint: string
  segIndex: number
  egress: Stage3ControlledEgressResult
  /** 可选覆盖（供单测注入，默认延迟加载 `fts-sync-hooks.queueFtsSync`） */
  queueFtsSyncFn?: (fileFingerprint: string) => void
}

export interface PersistStage3EgressResult {
  tagsPersisted: number
  descriptionBackfilled: boolean
  segmentsIndexed: number
  ftsQueued: boolean
}

function getDefaultQueueFtsSync(): (fileFingerprint: string) => void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('../analysis-queue-service/fts-sync-hooks') as {
      queueFtsSync?: (fileFingerprint: string) => void
    }
    if (typeof mod.queueFtsSync === 'function') {
      return mod.queueFtsSync
    }
  } catch (err) {
    logger.warn(
      LogCategory.AI_SERVICE,
      `[AvEnhanceStage3Persistence] 加载 queueFtsSync 失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
  return () => {}
}

export function persistStage3ControlledEgress(
  params: PersistStage3EgressParams
): PersistStage3EgressResult {
  const { db, workspaceId, fileFingerprint, segIndex, egress } = params
  let tagsPersisted = 0
  const descriptionBackfilled = false
  let segmentsIndexed = 0
  let ftsQueued = false

  try {
    const commitTx = db.transaction(() => {
      const fileRow = db
        .prepare('SELECT language FROM files WHERE file_fingerprint = ? LIMIT 1')
        .get(fileFingerprint) as { language?: string | null } | undefined

      if (!fileRow) {
        logger.warn(
          LogCategory.AI_SERVICE,
          `[AvEnhanceStage3Persistence] 目标文件在 files 表中不存在，跳过 Stage 3 写回 (workspace=${workspaceId}, fp=${fileFingerprint}, seg=${segIndex})`
        )
        return
      }

      const language = fileRow.language?.trim() || 'zh-CN'

      if (egress.tags.length > 0) {
        TagReconciliationArbiter.reconcileAndSaveNormalized({
          db,
          fileFingerprint,
          groundTruthTags: egress.tags,
          clearTagGroups: [],
          language
        })
        tagsPersisted = egress.tags.length
      }

      if (tagsPersisted > 0) {
        db.prepare('UPDATE files SET pinyin_state = 0 WHERE file_fingerprint = ?').run(
          fileFingerprint
        )
      }

      // 同事务直读 video_av_enhancements 最新 stage3_summary_json，原子更新分段结构化索引
      const hasSegmentTable = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'video_av_segment_index'"
        )
        .get()
      if (hasSegmentTable) {
        const enhRow = db
          .prepare(
            `SELECT stage3_summary_json
             FROM video_av_enhancements
             WHERE workspace_id = ? AND file_fingerprint = ? AND seg_index = ?
               AND stage3_status = 'done' AND stage3_summary_json IS NOT NULL
             LIMIT 1`
          )
          .get(String(workspaceId), fileFingerprint, segIndex) as
          | { stage3_summary_json?: string | null }
          | undefined

        if (enhRow?.stage3_summary_json) {
          try {
            const parsed = JSON.parse(enhRow.stage3_summary_json) as { segments?: unknown }
            const normalized = normalizeStage3Segments(parsed?.segments)
            segmentsIndexed = replaceStage3SegmentIndex(
              db,
              workspaceId,
              fileFingerprint,
              normalized
            )
          } catch (parseErr) {
            logger.warn(
              LogCategory.AI_SERVICE,
              `[AvEnhanceStage3Persistence] 解析 stage3_summary_json 写入分段索引失败 (workspace=${workspaceId}, fp=${fileFingerprint}): ${
                parseErr instanceof Error ? parseErr.message : String(parseErr)
              }`
            )
          }
        }
      }
    })
    commitTx()
  } catch (err) {
    tagsPersisted = 0
    segmentsIndexed = 0
    logger.warn(
      LogCategory.AI_SERVICE,
      `[AvEnhanceStage3Persistence] Stage 3 事务落库失败 (workspace=${workspaceId}, fp=${fileFingerprint}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  if (tagsPersisted > 0) {
    try {
      const enqueueFts = params.queueFtsSyncFn ?? getDefaultQueueFtsSync()
      enqueueFts(fileFingerprint)
      ftsQueued = true
    } catch (err) {
      logger.warn(
        LogCategory.AI_SERVICE,
        `[AvEnhanceStage3Persistence] 触发 FTS 增量同步失败 (fp=${fileFingerprint}): ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }
  }

  return { tagsPersisted, descriptionBackfilled, segmentsIndexed, ftsQueued }
}
