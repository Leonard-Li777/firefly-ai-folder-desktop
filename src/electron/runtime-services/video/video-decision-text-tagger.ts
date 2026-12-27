/**
 * Video Timeline `decision_text` Segment Tagging Entry (§2.5 / §6 Pitfall 5 / Ticket 05)
 *
 * - Prefers reading directly from `video_av_segment_index` (`seg_index`, `start_sec`, `end_sec`, `summary`, `speech_text`).
 * - Falls back to provided ASR/subtitle segments when Stage 3 index is not yet ready.
 * - Stores tags in existing `file_chunk_tags` table (zero schema change) with:
 *   - `source = 'decision_text'`
 *   - `chunk_index = 1_000_000 + seg_index`
 * - // @pitfall: 严禁将 source = 'visual' 时间轴标签送入文本决策模型精校
 */

import type Database from 'better-sqlite3'
import { LogCategory, logger, normalizeViaParentCode } from '@firefly/shared'
import {
  sanitizeUntrustedText,
  type DecisionQuestion,
  type DecisionRuntimePort
} from '../ai/decision-runtime-port'
import {
  VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET,
  VIDEO_DECISION_TEXT_SOURCE
} from './video-chunk-tag-coalescing'

export interface VideoTextSegmentInput {
  segIndex: number
  startSec: number
  endSec: number
  summary?: string | null
  speechText?: string | null
}

export interface VideoDecisionCandidateTag {
  tagCode: string
  description: string
  viaParentCode?: string | null
}

export interface DecisionTextChunkTagWriteRow {
  segIndex: number
  chunkIndex: number
  startSec: number
  endSec: number
  tagCode: string
  viaParentCode: string
  confidence: number
  source: typeof VIDEO_DECISION_TEXT_SOURCE
}

export interface TagVideoTextSegmentsOptions {
  db: Database.Database
  fileFingerprint: string
  workspaceId?: number | string
  port: DecisionRuntimePort
  candidateTags: readonly VideoDecisionCandidateTag[]
  /** Fallback ASR / subtitle segments used ONLY when `video_av_segment_index` has no rows */
  fallbackAsrSegments?: readonly VideoTextSegmentInput[]
  /** Minimum Noul probability to persist when route is not explicit 'auto' (default 0.65) */
  minConfidence?: number
  signal?: AbortSignal
  /** Optional persistence callback (defaults to idempotent SQL replacement on `source = 'decision_text'`) */
  persistTags?: (fileFingerprint: string, rows: readonly DecisionTextChunkTagWriteRow[]) => void
}

export interface TagVideoTextSegmentsResult {
  segmentSource: 'stage3_index' | 'asr_fallback' | 'none'
  segmentsProcessed: number
  tagsWritten: number
  rows: DecisionTextChunkTagWriteRow[]
}

/**
 * Loads Stage 3 segment rows from `video_av_segment_index` without touching `file_chunk_tags (source='visual')`.
 */
export function loadStage3TextSegments(
  db: Database.Database,
  fileFingerprint: string,
  workspaceId?: number | string
): VideoTextSegmentInput[] {
  if (!fileFingerprint) return []
  try {
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'video_av_segment_index'"
      )
      .get()
    if (!hasTable) return []

    const rows =
      workspaceId !== undefined
        ? (db
            .prepare(
              `SELECT seg_index AS segIndex, start_sec AS startSec, end_sec AS endSec,
                      summary, speech_text AS speechText
               FROM video_av_segment_index
               WHERE workspace_id = ? AND file_fingerprint = ?
               ORDER BY seg_index ASC`
            )
            .all(String(workspaceId), fileFingerprint) as VideoTextSegmentInput[])
        : (db
            .prepare(
              `SELECT seg_index AS segIndex, start_sec AS startSec, end_sec AS endSec,
                      summary, speech_text AS speechText
               FROM video_av_segment_index
               WHERE file_fingerprint = ?
               ORDER BY seg_index ASC`
            )
            .all(fileFingerprint) as VideoTextSegmentInput[])

    return rows.map(r => ({
      segIndex: Number(r.segIndex),
      startSec: Number(r.startSec) || 0,
      endSec: Math.max(Number(r.startSec) || 0, Number(r.endSec) || 0),
      summary: r.summary ?? null,
      speechText: r.speechText ?? null
    }))
  } catch (err) {
    logger.warn(
      LogCategory.DATABASE,
      `[video-decision-text-tagger] 读取 video_av_segment_index 失败 (fileFingerprint=${fileFingerprint}):`,
      err
    )
    return []
  }
}

/**
 * Idempotently replaces only `source = 'decision_text'` rows for the given file fingerprint.
 * // @pitfall: 严禁触碰或覆盖 source = 'visual' 视觉时间轴标签
 */
export function replaceDecisionTextChunkTagsInDb(
  db: Database.Database,
  fileFingerprint: string,
  rows: readonly DecisionTextChunkTagWriteRow[]
): void {
  if (!fileFingerprint) return
  const tx = db.transaction(() => {
    // @pitfall: 仅幂等替换同源 decision_text 切片，严禁误删 source = 'visual'
    db.prepare(`DELETE FROM file_chunk_tags WHERE file_fingerprint = ? AND source = ?`).run(
      fileFingerprint,
      VIDEO_DECISION_TEXT_SOURCE
    )

    if (rows.length === 0) return

    const insertStmt = db.prepare(`
      INSERT INTO file_chunk_tags (
        file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_fingerprint, chunk_index, tag_code, via_parent_code, source) DO UPDATE SET
        confidence = MAX(file_chunk_tags.confidence, excluded.confidence),
        start_sec = MIN(file_chunk_tags.start_sec, excluded.start_sec),
        end_sec = MAX(file_chunk_tags.end_sec, excluded.end_sec)
    `)

    for (const row of rows) {
      const normalizedCode = row.tagCode.trim().toLowerCase()
      if (!normalizedCode) continue
      const safeChunkIndex =
        row.chunkIndex >= VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET
          ? row.chunkIndex
          : VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET + Math.max(0, Math.floor(row.segIndex))
      insertStmt.run(
        fileFingerprint,
        safeChunkIndex,
        normalizedCode,
        normalizeViaParentCode(row.viaParentCode),
        Math.max(0, Math.min(1, row.confidence)),
        VIDEO_DECISION_TEXT_SOURCE,
        row.startSec,
        row.endSec
      )
    }
  })
  tx()
}

function truncateAndSanitize(
  input: string,
  maxChars: number,
  reservedTokens: readonly string[] = []
): string {
  const truncated = input.length > maxChars ? input.slice(0, maxChars) : input
  return sanitizeUntrustedText(truncated, reservedTokens)
}

function buildSegmentTextState(seg: VideoTextSegmentInput): string {
  const parts: string[] = []
  if (seg.summary && seg.summary.trim()) {
    parts.push(`summary: ${truncateAndSanitize(seg.summary, 600)}`)
  }
  if (seg.speechText && seg.speechText.trim()) {
    parts.push(`speech: ${truncateAndSanitize(seg.speechText, 800)}`)
  }
  return parts.join('\n')
}

export async function tagVideoTextSegmentsWithDecision(
  options: TagVideoTextSegmentsOptions
): Promise<TagVideoTextSegmentsResult> {
  const { db, fileFingerprint, workspaceId, port, candidateTags, signal } = options
  if (!fileFingerprint || candidateTags.length === 0 || signal?.aborted) {
    return { segmentSource: 'none', segmentsProcessed: 0, tagsWritten: 0, rows: [] }
  }

  // @pitfall: 严禁将 source = 'visual' 时间轴标签送入文本决策模型精校
  const stage3Segments = loadStage3TextSegments(db, fileFingerprint, workspaceId)
  let segmentSource: 'stage3_index' | 'asr_fallback' | 'none' = 'none'
  let segments: VideoTextSegmentInput[] = []

  if (stage3Segments.length > 0) {
    segmentSource = 'stage3_index'
    segments = stage3Segments
  } else if (options.fallbackAsrSegments && options.fallbackAsrSegments.length > 0) {
    segmentSource = 'asr_fallback'
    segments = [...options.fallbackAsrSegments].sort((a, b) => a.segIndex - b.segIndex)
  } else {
    return { segmentSource: 'none', segmentsProcessed: 0, tagsWritten: 0, rows: [] }
  }

  const minConfidence = options.minConfidence ?? 0.65
  const writeRows: DecisionTextChunkTagWriteRow[] = []
  let segmentsProcessed = 0

  for (const seg of segments) {
    if (signal?.aborted) break
    const textState = buildSegmentTextState(seg)
    if (!textState) continue

    segmentsProcessed += 1
    const questions: DecisionQuestion[] = candidateTags.map((tag, idx) => ({
      id: `seg_${seg.segIndex}_tag_${idx}`,
      type: 'noul',
      instructions: `Does this video transcript segment clearly discuss or match the tag "${truncateAndSanitize(tag.description, 120)}"?`
    }))

    try {
      const result = await port.batchEvaluate(
        {
          seg_index: seg.segIndex,
          start_sec: seg.startSec,
          end_sec: seg.endSec,
          text: textState
        },
        questions,
        { signal }
      )

      if (!result || result.tier === 'tier3_deterministic_fallback') {
        continue
      }

      for (let idx = 0; idx < candidateTags.length; idx += 1) {
        const tag = candidateTags[idx]
        const ans = result.answers[`seg_${seg.segIndex}_tag_${idx}`]
        if (!ans || ans.type !== 'noul') continue
        const prob = typeof ans.noulProbability === 'number' ? ans.noulProbability : 0
        if (!Number.isFinite(prob)) continue
        if (ans.route === 'abstain') continue
        if (ans.route !== 'auto' && prob < minConfidence) continue
        if (prob < minConfidence) continue

        writeRows.push({
          segIndex: seg.segIndex,
          chunkIndex:
            VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET + Math.max(0, Math.floor(seg.segIndex)),
          startSec: seg.startSec,
          endSec: Math.max(seg.startSec, seg.endSec),
          tagCode: tag.tagCode.trim().toLowerCase(),
          viaParentCode: normalizeViaParentCode(tag.viaParentCode),
          confidence: Math.max(0, Math.min(1, prob)),
          source: VIDEO_DECISION_TEXT_SOURCE
        })
      }
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE,
        `[video-decision-text-tagger] 文本切片决策打标跳过 (fileFingerprint=${fileFingerprint}, segIndex=${seg.segIndex}):`,
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  if (options.persistTags) {
    options.persistTags(fileFingerprint, writeRows)
  } else {
    replaceDecisionTextChunkTagsInDb(db, fileFingerprint, writeRows)
  }

  return {
    segmentSource,
    segmentsProcessed,
    tagsWritten: writeRows.length,
    rows: writeRows
  }
}
