/**
 * WeMM Stage 3 受控出场落库适配器
 *
 * 职责：
 * - 将 `processStage3SummaryEgress` 产出的已准入受控/扩展标签（`NormalizedPipelineTagInput[]`）
 *   复用既有 `TagReconciliationArbiter.reconcileAndSaveNormalized` 增量写入标签体系，绝不重复造轮子；
 * - 仅在 `files.description` 为空时无损补写 Stage 3 汇总文本，绝不覆盖用户或 Stage 1 既有描述；
 * - 标签或描述有写入时置脏 `files.pinyin_state = 0` 并触发 `queueFtsSync`，确保 FTS5 与拼音检索立即生效。
 */

import type { Database } from 'better-sqlite3'
import { logger, LogCategory } from '@firefly/shared'
import { TagReconciliationArbiter } from '@firefly/core-engine'
import type { Stage3ControlledEgressResult } from '@firefly/core-engine/av-enhance/wemm-stage3-egress'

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

function buildStage3DescriptionText(egress: Stage3ControlledEgressResult): string {
  const parts: string[] = []
  const summary = egress.textSource.combinedSummary?.trim()
  if (summary) parts.push(summary)
  const speech = egress.textSource.combinedSpeechText?.trim()
  if (speech && !summary?.includes(speech)) {
    parts.push(speech)
  }
  return parts.join('\n\n').trim()
}

export function persistStage3ControlledEgress(
  params: PersistStage3EgressParams
): PersistStage3EgressResult {
  const { db, workspaceId, fileFingerprint, segIndex, egress } = params
  let tagsPersisted = 0
  let descriptionBackfilled = false
  let ftsQueued = false

  const candidateDesc = buildStage3DescriptionText(egress)

  try {
    const commitTx = db.transaction(() => {
      const fileRow = db
        .prepare('SELECT language, description FROM files WHERE file_fingerprint = ? LIMIT 1')
        .get(fileFingerprint) as
        | { language?: string | null; description?: string | null }
        | undefined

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

      const existingDesc = typeof fileRow.description === 'string' ? fileRow.description.trim() : ''
      if (!existingDesc && candidateDesc) {
        const updated = db
          .prepare(
            `UPDATE files
             SET description = ?, pinyin_state = 0
             WHERE file_fingerprint = ?
               AND TRIM(COALESCE(description, '')) = ''`
          )
          .run(candidateDesc, fileFingerprint)
        descriptionBackfilled = updated.changes > 0
      }

      if (tagsPersisted > 0 && !descriptionBackfilled) {
        db.prepare('UPDATE files SET pinyin_state = 0 WHERE file_fingerprint = ?').run(
          fileFingerprint
        )
      }
    })
    commitTx()
  } catch (err) {
    tagsPersisted = 0
    descriptionBackfilled = false
    logger.warn(
      LogCategory.AI_SERVICE,
      `[AvEnhanceStage3Persistence] Stage 3 事务落库失败 (workspace=${workspaceId}, fp=${fileFingerprint}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  if (tagsPersisted > 0 || descriptionBackfilled) {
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

  return { tagsPersisted, descriptionBackfilled, ftsQueued }
}
