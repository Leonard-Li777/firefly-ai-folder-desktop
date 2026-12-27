import type { Database, Statement } from 'better-sqlite3'
import type { VideoChunkRecord } from '@firefly/types'
import {
  LogCategory,
  logger,
  cleanSmartName,
  isTagProvenanceGroup,
  TAG_PROVENANCE_GROUPS,
  getCanonicalConceptName,
  isTagAdmissible,
  isControlledTagCode,
  normalizeViaParentCode,
  normalizeFileExtension,
  computeMedianChunkSpanSec,
  shouldCurateCoalescedTag,
  extractAnalysisElapsedMs,
  type TagProvenanceGroup
} from '@firefly/shared'
import {
  coalesceTagIntervalsBySource,
  getVideoChunkTagSourceOrder
} from '../../../video/video-chunk-tag-coalescing'
import {
  replaceDecisionTextChunkTagsInDb,
  type DecisionTextChunkTagWriteRow
} from '../../../video/video-decision-text-tagger'
import { t } from '@app/languages'
import * as path from 'path'
import * as fs from 'fs'
import { AccessTimeBatchUpdater } from '../../access-time-batch-updater'
import { ConfigOrchestrator } from '../../../../config/config-orchestrator'
import {
  isAnalyzedForMode,
  normalizeAnalysisMode,
  type AnalysisMode
} from '../../../../config/analysis-mode'
import {
  compressText,
  decompressText,
  compressJson,
  decompressJson
} from '../../../../utils/text-compressor'
import { buildPinyinIndexRow, computePinyinSrcHash } from '../../../utils/pinyin-text'

import { getActiveControlledPreResolveHooks } from '@firefly/core-engine'
import { FileQueryMixin } from './file-query'
import { MAX_SEGMENT_ATTEMPTS, type VideoCoverageStats } from './shared'

/**
 * FileDao 视频时序 mixin（Ticket 10 · 大文件模块化拆分）。
 *
 * 承载视频时序切片与视频片段调度：insertVideoChunks、getVideoChunks、deleteVideoChunks、
 * upsertVideoSegment、各片段状态机（processing/failed/completed/rollback）、
 * getVideoSegments、getVideoCoverageStatsBatch、片段锁/解锁与启动续作清理。
 *
 * 全部代码自 `file-dao.ts` 原样搬移，未改动任何逻辑、命名或注释措辞。
 */
export class FileVideoMixin extends FileQueryMixin {
  /**
   * [Issue 04 Step 3] 幂等 upsert 写入视频切片元数据。
   *
   * 旧实现按指纹「整表 DELETE 后重插」，分段续跑时本次仅携带新段 chunks，
   * 整表 DELETE 会把 DB 中幸存的前序段 chunks 一并抹掉（FIN-12 / Spec §3.1.C.3）。
   * 现改为按 (file_fingerprint, chunk_index) 唯一键 upsert：已存在则原地更新，
   * 不存在的段保持不动，彻底杜绝续跑丢前序 chunks。
   */
  insertVideoChunks(chunks: VideoChunkRecord[]): void {
    if (!chunks || chunks.length === 0) return
    const upsertStmt = this.db.prepare(`
      INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec, meta, sampling_interval_seconds)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_fingerprint, chunk_index) DO UPDATE SET
        start_sec = excluded.start_sec,
        end_sec = excluded.end_sec,
        rep_pts_sec = excluded.rep_pts_sec,
        meta = excluded.meta,
        sampling_interval_seconds = excluded.sampling_interval_seconds
    `)
    const persistedControlledCodes = new Set<string>()
    this.db.transaction(() => {
      for (const c of chunks) {
        const parsedMeta =
          typeof c.meta === 'string'
            ? (() => {
                try {
                  return JSON.parse(c.meta)
                } catch (err) {
                  logger.warn(
                    LogCategory.DATABASE,
                    `[FileVideoMixin] 解析视频切片 meta JSON 失败 (fileFingerprint=${c.fileFingerprint}, chunkIndex=${c.chunkIndex}):`,
                    err
                  )
                  return {}
                }
              })()
            : c.meta || {}
        upsertStmt.run(
          c.fileFingerprint,
          c.chunkIndex,
          c.startSec,
          c.endSec,
          c.repPtsSec ?? null,
          typeof c.meta === 'string' ? c.meta : JSON.stringify(c.meta || {}),
          c.samplingIntervalSeconds ?? 1.0
        )
        this.upsertChunkVisualTagsRow(
          c.fileFingerprint,
          c.chunkIndex,
          c.startSec,
          c.endSec,
          parsedMeta,
          persistedControlledCodes
        )
      }
    })()
    if (persistedControlledCodes.size > 0) {
      getActiveControlledPreResolveHooks()?.onControlledCodesPersisted?.(
        Array.from(persistedControlledCodes)
      )
    }
  }

  /**
   * [Issue 04 Step 3 / FIN-12] 每完成一段，单事务内仅按该段 [startSec, endSec) 区间替换 chunks。
   *
   * 先删除落在该段时间窗内的旧切片，再插入本段最新切片，使「分段续跑」在崩溃重启后
   * 只需重算未完成段，已完成段的 chunks 在 DB 中稳定留存。
   */
  replaceVideoChunksInRange(
    fileFingerprint: string,
    chunks: VideoChunkRecord[],
    startSec: number,
    endSec: number
  ): void {
    if (!fileFingerprint) return
    const selectAffectedStmt = this.db.prepare(
      `SELECT chunk_index FROM file_video_chunks
       WHERE file_fingerprint = ? AND start_sec >= ? AND start_sec < ?`
    )
    const deleteStmt = this.db.prepare(
      `DELETE FROM file_video_chunks
       WHERE file_fingerprint = ? AND start_sec >= ? AND start_sec < ?`
    )
    const insertStmt = this.db.prepare(`
      INSERT INTO file_video_chunks (file_fingerprint, chunk_index, start_sec, end_sec, rep_pts_sec, meta, sampling_interval_seconds)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_fingerprint, chunk_index) DO UPDATE SET
        start_sec = excluded.start_sec,
        end_sec = excluded.end_sec,
        rep_pts_sec = excluded.rep_pts_sec,
        meta = excluded.meta,
        sampling_interval_seconds = excluded.sampling_interval_seconds
    `)
    const persistedControlledCodes = new Set<string>()
    this.db.transaction(() => {
      const affectedRows = selectAffectedStmt.all(fileFingerprint, startSec, endSec) as Array<{
        chunk_index: number
      }>
      const affectedChunkIndices = affectedRows.map(r => r.chunk_index)
      deleteStmt.run(fileFingerprint, startSec, endSec)
      this.deleteChunkTagsInRange(fileFingerprint, startSec, endSec, affectedChunkIndices)
      for (const c of chunks) {
        const parsedMeta =
          typeof c.meta === 'string'
            ? (() => {
                try {
                  return JSON.parse(c.meta)
                } catch (err) {
                  logger.warn(
                    LogCategory.DATABASE,
                    `[FileVideoMixin] 解析视频切片 meta JSON 失败 (fileFingerprint=${c.fileFingerprint}, chunkIndex=${c.chunkIndex}):`,
                    err
                  )
                  return {}
                }
              })()
            : c.meta || {}
        insertStmt.run(
          c.fileFingerprint,
          c.chunkIndex,
          c.startSec,
          c.endSec,
          c.repPtsSec ?? null,
          typeof c.meta === 'string' ? c.meta : JSON.stringify(c.meta || {}),
          c.samplingIntervalSeconds ?? 1.0
        )
        this.upsertChunkVisualTagsRow(
          c.fileFingerprint,
          c.chunkIndex,
          c.startSec,
          c.endSec,
          parsedMeta,
          persistedControlledCodes
        )
      }
    })()
    if (persistedControlledCodes.size > 0) {
      getActiveControlledPreResolveHooks()?.onControlledCodesPersisted?.(
        Array.from(persistedControlledCodes)
      )
    }
  }

  /**
   * 按文件指纹获取全部时序切片，按切片索引升序排序
   */
  getVideoChunks(fileFingerprint: string): Array<{
    id?: number
    fileFingerprint: string
    chunkIndex: number
    startSec: number
    endSec: number
    repPtsSec: number
    meta: Record<string, any>
    samplingIntervalSeconds: number
    createdAt?: string
  }> {
    if (!fileFingerprint) return []
    const rows = this.db
      .prepare(
        `SELECT id, file_fingerprint as fileFingerprint, chunk_index as chunkIndex, start_sec as startSec, end_sec as endSec, COALESCE(rep_pts_sec, start_sec) as repPtsSec, meta, sampling_interval_seconds as samplingIntervalSeconds, created_at as createdAt
         FROM file_video_chunks
         WHERE file_fingerprint = ?
         ORDER BY chunk_index ASC`
      )
      .all(fileFingerprint) as Array<{
      id?: number
      fileFingerprint: string
      chunkIndex: number
      startSec: number
      endSec: number
      repPtsSec: number
      meta: string | Record<string, any>
      samplingIntervalSeconds: number
      createdAt?: string
    }>
    return rows.map(r => {
      let parsedMeta: Record<string, any> = {}
      if (r.meta) {
        try {
          parsedMeta = typeof r.meta === 'string' ? JSON.parse(r.meta) : r.meta
        } catch (err) {
          logger.warn(
            LogCategory.DATABASE,
            `[FileVideoMixin] 读取视频切片 meta JSON 失败 (fileFingerprint=${r.fileFingerprint}, chunkIndex=${r.chunkIndex}):`,
            err
          )
          parsedMeta = {}
        }
      }
      return {
        ...r,
        repPtsSec: Number(r.repPtsSec ?? r.startSec),
        meta: parsedMeta
      }
    })
  }

  /**
   * 按文件指纹删除切片记录。
   * - `scope: 'visual'`：仅清理视觉切片与 `source = 'visual'` 标签，保留 `decision_text`；
   * - `scope: 'all'`（默认，向后兼容整文件删除）：全清该文件所有切片与标签。
   */
  deleteVideoChunks(fileFingerprint: string, options?: { scope?: 'visual' | 'all' }): void {
    if (!fileFingerprint) return
    const scope = options?.scope ?? 'all'
    this.db.prepare(`DELETE FROM file_video_chunks WHERE file_fingerprint = ?`).run(fileFingerprint)
    try {
      if (scope === 'visual') {
        // @pitfall: 仅清视觉切片时必须限定 source = 'visual'，避免误删 decision_text
        this.db
          .prepare(`DELETE FROM file_chunk_tags WHERE file_fingerprint = ? AND source = 'visual'`)
          .run(fileFingerprint)
      } else {
        this.db
          .prepare(`DELETE FROM file_chunk_tags WHERE file_fingerprint = ?`)
          .run(fileFingerprint)
      }
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE,
        `[FileVideoMixin] 清理 file_chunk_tags 失败 (fileFingerprint=${fileFingerprint}, scope=${scope}):`,
        err
      )
    }
  }

  /**
   * 仅清理视觉切片及 `source = 'visual'` 标签（保留 `source = 'decision_text'`）。
   */
  deleteVisualVideoChunks(fileFingerprint: string): void {
    this.deleteVideoChunks(fileFingerprint, { scope: 'visual' })
  }

  /**
   * 幂等替换某视频文件下 `source = 'decision_text'` 的切片标签（固定 `chunk_index = 1_000_000 + seg_index`）。
   */
  replaceDecisionTextChunkTags(
    fileFingerprint: string,
    rows: readonly DecisionTextChunkTagWriteRow[]
  ): void {
    replaceDecisionTextChunkTagsInDb(this.db, fileFingerprint, rows)
  }

  private deleteChunkTagsInRange(
    fileFingerprint: string,
    startSec: number,
    endSec: number,
    affectedChunkIndices: number[] = []
  ): void {
    try {
      if (affectedChunkIndices.length > 0) {
        const CHUNK_BATCH = 500
        for (let i = 0; i < affectedChunkIndices.length; i += CHUNK_BATCH) {
          const slice = affectedChunkIndices.slice(i, i + CHUNK_BATCH)
          const placeholders = slice.map(() => '?').join(',')
          // @pitfall: 视觉切片清理与 LEFT JOIN 必须限定 source = 'visual'，decision_text 使用 1_000_000 + seg_index 命名空间
          this.db
            .prepare(
              `DELETE FROM file_chunk_tags
               WHERE file_fingerprint = ? AND source = 'visual' AND chunk_index IN (${placeholders})`
            )
            .run(fileFingerprint, ...slice)
        }
      }
      // 兜底按时间半开区间 [startSec, endSec) 清理（仅清视觉切片，不误删右端点 start_sec = endSec 或 decision_text）
      // @pitfall: 视觉切片清理与 LEFT JOIN 必须限定 source = 'visual'，decision_text 使用 1_000_000 + seg_index 命名空间
      this.db
        .prepare(
          `DELETE FROM file_chunk_tags
           WHERE file_fingerprint = ? AND source = 'visual' AND start_sec >= ? AND start_sec < ?`
        )
        .run(fileFingerprint, startSec, endSec)
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE,
        `[FileVideoMixin] 区间清理 file_chunk_tags 失败 (fileFingerprint=${fileFingerprint}, range=[${startSec},${endSec})):`,
        err
      )
    }
  }

  private upsertChunkVisualTagsRow(
    fileFingerprint: string,
    chunkIndex: number,
    startSec: number,
    endSec: number,
    meta: Record<string, any>,
    persistedControlledCodes?: Set<string>
  ): void {
    const visualTags = Array.isArray(meta?.visual_tags) ? meta.visual_tags : []
    if (visualTags.length === 0) return
    try {
      const stmt = this.db.prepare(`
        INSERT INTO file_chunk_tags (
          file_fingerprint, chunk_index, tag_code, via_parent_code, confidence, source, start_sec, end_sec
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint, chunk_index, tag_code, via_parent_code, source) DO UPDATE SET
          confidence = MAX(file_chunk_tags.confidence, excluded.confidence),
          start_sec = MIN(file_chunk_tags.start_sec, excluded.start_sec),
          end_sec = MAX(file_chunk_tags.end_sec, excluded.end_sec)
      `)
      for (const tag of visualTags) {
        if (!tag || typeof tag !== 'object') continue
        const tagCode = typeof tag.code === 'string' ? tag.code.trim().toLowerCase() : ''
        if (!tagCode) continue
        const viaParentCode = normalizeViaParentCode(tag.via_parent_code)
        const rawConfidence =
          typeof tag.confidence === 'number' && Number.isFinite(tag.confidence) ? tag.confidence : 0
        const confidence = Math.max(0, Math.min(1, rawConfidence))
        const source =
          typeof tag.source === 'string' && tag.source.trim()
            ? tag.source.trim().toLowerCase()
            : 'visual'
        stmt.run(
          fileFingerprint,
          chunkIndex,
          tagCode,
          viaParentCode,
          confidence,
          source,
          startSec,
          endSec
        )
        if (persistedControlledCodes && isControlledTagCode(tagCode)) {
          persistedControlledCodes.add(tagCode)
        }
      }
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE,
        `[FileVideoMixin] 写入 file_chunk_tags 失败 (fileFingerprint=${fileFingerprint}, chunkIndex=${chunkIndex}):`,
        err
      )
    }
  }

  /**
   * 按文件指纹查询时间轴切片标签（Code-First v1.8.2：无 tagName，按时间升序，同片决胜由 TS 聚合层单一实现）
   */
  getVideoChunkTags(fileFingerprint: string): Array<{
    chunkIndex: number
    startSec: number
    endSec: number
    tagCode: string
    viaParentCode: string
    confidence: number
    source: string
    naturalBreakBefore: boolean
  }> {
    if (!fileFingerprint) return []
    try {
      const rows = this.db
        .prepare(
          `SELECT fct.chunk_index AS chunkIndex, fct.start_sec AS startSec, fct.end_sec AS endSec,
                  fct.tag_code AS tagCode, fct.via_parent_code AS viaParentCode,
                  fct.confidence, fct.source,
                  CASE
                    WHEN json_valid(fvc.meta) THEN COALESCE(json_extract(fvc.meta, '$.natural_break_before'), 0)
                    ELSE 0
                  END AS naturalBreakBefore
           FROM file_chunk_tags fct
           -- @pitfall: 视觉切片清理与 LEFT JOIN 必须限定 source = 'visual'，decision_text 自然回退 fct.start_sec
           LEFT JOIN file_video_chunks fvc
             ON fvc.file_fingerprint = fct.file_fingerprint
            AND fvc.chunk_index = fct.chunk_index
            AND fct.source = 'visual'
           WHERE fct.file_fingerprint = ?
           ORDER BY fct.start_sec ASC, fct.chunk_index ASC`
        )
        .all(fileFingerprint) as Array<{
        chunkIndex: number
        startSec: number
        endSec: number
        tagCode: string
        viaParentCode: string | null
        confidence: number
        source: string
        naturalBreakBefore: number | boolean | null
      }>
      return rows.map(r => ({
        chunkIndex: r.chunkIndex,
        startSec: r.startSec,
        endSec: r.endSec,
        tagCode: r.tagCode,
        viaParentCode: normalizeViaParentCode(r.viaParentCode),
        confidence: r.confidence,
        source: r.source,
        naturalBreakBefore: Boolean(r.naturalBreakBefore)
      }))
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE,
        `[FileVideoMixin] 查询 file_chunk_tags 失败 (fileFingerprint=${fileFingerprint}):`,
        err
      )
      return []
    }
  }

  /**
   * 按区间合并 (Interval Coalescing) + 真实并集覆盖时长与显著性聚合视频切片标签，供文件级收敛与播放器时间轴跳轴定位 (#93 / Spec v1.8.2)
   */
  getAggregatedVideoChunkTags(
    fileFingerprint: string,
    opts?: {
      minFrequency?: number
      minConfidence?: number
      highConfidenceBypass?: number
      limit?: number | null
      sortBy?: 'time' | 'score'
    }
  ): Array<{
    tagCode: string
    viaParentCode: string
    source: string
    frequency: number
    episodeCount: number
    maxConfidence: number
    firstStartSec: number
    rawUnionDurationSec: number
    medianSpanSec: number
    timestamps: Array<{ chunkIndex: number; startSec: number; endSec: number; confidence: number }>
  }> {
    const raw = this.getVideoChunkTags(fileFingerprint)
    if (raw.length === 0) return []
    const minFrequency = Math.max(1, opts?.minFrequency ?? 2)
    const minConfidence = opts?.minConfidence ?? 0.5
    const highConfidenceBypass = opts?.highConfidenceBypass ?? 0.78
    const sortBy = opts?.sortBy ?? 'time'
    const hasNoLimit = opts?.limit === 0 || opts?.limit === null
    const limit = hasNoLimit ? Number.POSITIVE_INFINITY : Math.max(1, opts?.limit ?? 16)

    let medianSpanSec = computeMedianChunkSpanSec([])
    try {
      const spanRows = this.db
        .prepare(
          `SELECT start_sec AS startSec, end_sec AS endSec,
                  CASE
                    WHEN json_valid(meta) THEN COALESCE(json_extract(meta, '$.degenerate_blank'), 0)
                    ELSE 0
                  END AS degenerateBlank
           FROM file_video_chunks
           WHERE file_fingerprint = ?`
        )
        .all(fileFingerprint) as Array<{
        startSec: number
        endSec: number
        degenerateBlank: number | boolean | null
      }>
      medianSpanSec = computeMedianChunkSpanSec(
        spanRows.map(r => ({
          startSec: r.startSec,
          endSec: r.endSec,
          isDegenerateBlank: Boolean(r.degenerateBlank)
        }))
      )
    } catch {
      // 缺表或最小测试夹具下平稳回退默认 5.0s
    }

    const coalesced = coalesceTagIntervalsBySource(raw, { medianSpanSec, minConfidence })

    const filtered = coalesced.filter(item =>
      shouldCurateCoalescedTag({
        maxConfidence: item.maxConfidence,
        episodeCount: item.episodeCount,
        rawUnionDurationSec: item.rawUnionDurationSec,
        medianSpanSec,
        minFrequency,
        minConfidence,
        highConfidenceBypass
      })
    )

    if (sortBy === 'score') {
      filtered.sort((a, b) => {
        const srcDiff =
          getVideoChunkTagSourceOrder(a.source) - getVideoChunkTagSourceOrder(b.source)
        if (srcDiff !== 0) return srcDiff
        const scoreA = a.maxConfidence + Math.min(0.4, (a.episodeCount - 1) * 0.1)
        const scoreB = b.maxConfidence + Math.min(0.4, (b.episodeCount - 1) * 0.1)
        return scoreB - scoreA || a.firstStartSec - b.firstStartSec
      })
    } else {
      filtered.sort(
        (a, b) =>
          a.firstStartSec - b.firstStartSec ||
          getVideoChunkTagSourceOrder(a.source) - getVideoChunkTagSourceOrder(b.source) ||
          b.maxConfidence - a.maxConfidence
      )
    }

    const sliced = Number.isFinite(limit) ? filtered.slice(0, limit) : filtered

    return sliced.map(item => ({
      tagCode: item.tagCode,
      viaParentCode: item.viaParentCode,
      source: item.source,
      frequency: item.episodeCount,
      episodeCount: item.episodeCount,
      maxConfidence: item.maxConfidence,
      firstStartSec: item.firstStartSec,
      rawUnionDurationSec: item.rawUnionDurationSec,
      medianSpanSec,
      timestamps: item.timestamps
    }))
  }

  /**
   * 通过物理路径反查文件指纹并获取聚合后的切片时间轴标签（供播放器跳轴定位直接调用）
   */
  getVideoChunkTagsByFilePath(
    filePath: string,
    opts?: {
      minFrequency?: number
      minConfidence?: number
      highConfidenceBypass?: number
      limit?: number | null
      sortBy?: 'time' | 'score'
    }
  ): ReturnType<FileVideoMixin['getAggregatedVideoChunkTags']> {
    if (!filePath) return []
    try {
      const row = this.db
        .prepare(
          `SELECT file_fingerprint FROM workspace_files
           WHERE path = ? COLLATE NOCASE
           ORDER BY id DESC LIMIT 1`
        )
        .get(filePath) as { file_fingerprint?: string } | undefined
      if (!row?.file_fingerprint) return []
      return this.getAggregatedVideoChunkTags(row.file_fingerprint, opts)
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE,
        `[FileVideoMixin] 按路径查询切片标签失败 (filePath=${filePath}):`,
        err
      )
      return []
    }
  }

  /**
   * 记录视频片段调度任务为 pending (Phase 2 流式流水线 / ISS-37)
   */
  upsertVideoSegment(segment: {
    id: string
    fileId: string
    segmentIndex: number
    startPtsSec: number
    endPtsSec: number
    paramsHash: string
    status?: 'pending' | 'processing' | 'completed' | 'failed'
    resetStatusOnConflict?: boolean
  }): void {
    const now = Date.now()
    const initialStatus = segment.status || 'pending'
    const conflictSet = segment.resetStatusOnConflict
      ? `start_pts_sec = excluded.start_pts_sec,
         end_pts_sec = excluded.end_pts_sec,
         params_hash = excluded.params_hash,
         status = excluded.status,
         attempt_count = 0,
         error_message = NULL,
         updated_at = excluded.updated_at`
      : `start_pts_sec = excluded.start_pts_sec,
         end_pts_sec = excluded.end_pts_sec,
         params_hash = excluded.params_hash,
         updated_at = excluded.updated_at`
    this.db
      .prepare(
        `INSERT INTO file_video_segments (
           id, file_fingerprint, segment_index, start_pts_sec, end_pts_sec,
           status, attempt_count, params_hash, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT(file_fingerprint, segment_index) DO UPDATE SET
           ${conflictSet}`
      )
      .run(
        segment.id,
        segment.fileId,
        segment.segmentIndex,
        segment.startPtsSec,
        segment.endPtsSec,
        initialStatus,
        segment.paramsHash,
        now,
        now
      )
  }

  /**
   * 清理指定序号及之后的多余切片调度记录（如重提缩容或动态窗口合并后遗留的幽灵尾片）
   */
  pruneVideoSegmentsFromIndex(fileId: string, fromSegmentIndex: number): number {
    if (!fileId) return 0
    const info = this.db
      .prepare('DELETE FROM file_video_segments WHERE file_fingerprint = ? AND segment_index >= ?')
      .run(fileId, fromSegmentIndex)
    return Number(info?.changes ?? 0)
  }

  /**
   * 派发视频片段执行：单条原子 CAS 认领并累加 attempt_count (FIN-02)
   * 仅在状态为 pending 且 attempt_count < MAX_SEGMENT_ATTEMPTS 时成功认领
   */
  markVideoSegmentProcessing(fileId: string, segmentIndex: number): boolean {
    const now = Date.now()
    const result = this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'processing',
             attempt_count = attempt_count + 1,
             updated_at = ?
         WHERE file_fingerprint = ?
           AND segment_index = ?
           AND status = 'pending'
           AND attempt_count < ${MAX_SEGMENT_ATTEMPTS}`
      )
      .run(now, fileId, segmentIndex)

    if (result.changes > 0) {
      return true
    }

    // 若未更新成功，检查是否由于重试超限触发毒药熔断
    const row = this.db
      .prepare(
        'SELECT status, attempt_count FROM file_video_segments WHERE file_fingerprint = ? AND segment_index = ?'
      )
      .get(fileId, segmentIndex) as { status: string; attempt_count: number } | undefined

    if (
      row &&
      row.attempt_count >= MAX_SEGMENT_ATTEMPTS &&
      row.status !== 'completed' &&
      row.status !== 'failed'
    ) {
      this.db
        .prepare(
          `UPDATE file_video_segments
           SET status = 'failed',
               error_message = 'Max retry attempts exceeded (poison pill guard)',
               updated_at = ?
           WHERE file_fingerprint = ? AND segment_index = ?`
        )
        .run(now, fileId, segmentIndex)
    }

    return false
  }

  /**
   * 失败回写与毒药熔断闭环 (FIN-02)
   * 异常时若 attempt_count >= 3 置为 failed 并记录错误，否则回退为 pending 供断点续作
   */
  markVideoSegmentFailedOrPending(fileId: string, segmentIndex: number, errorMsg: string): void {
    const now = Date.now()
    this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = CASE WHEN attempt_count >= ${MAX_SEGMENT_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
             error_message = ?,
             updated_at = ?
         WHERE file_fingerprint = ? AND segment_index = ? AND status = 'processing'`
      )
      .run(errorMsg, now, fileId, segmentIndex)
  }

  /**
   * 终态失败直落 failed（Spec v1.7.3 §2.4.2）：用于 budget_structural 或耗尽降级，绝不回滚 pending
   */
  markVideoSegmentTerminalFailed(fileId: string, segmentIndex: number, errorMsg: string): void {
    const now = Date.now()
    this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'failed',
             error_message = ?,
             updated_at = ?
         WHERE file_fingerprint = ? AND segment_index = ? AND status = 'processing'`
      )
      .run(errorMsg, now, fileId, segmentIndex)
  }

  /**
   * 修复历史中毒切片：`completed` 但零帧/零向量产出时重置为 `pending` 以便重新提取。
   * 仅命中空完成态，不影响正常已完成切片，也不消耗毒药重试配额。
   */
  resetEmptyCompletedVideoSegment(fileId: string, segmentIndex: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'pending',
             attempt_count = 0,
             error_message = NULL,
             updated_at = ?
         WHERE file_fingerprint = ?
           AND segment_index = ?
           AND status = 'completed'
           AND COALESCE(frame_count, 0) <= 0
           AND COALESCE(visual_embedded_count, 0) <= 0`
      )
      .run(Date.now(), fileId, segmentIndex)
    return result.changes > 0
  }

  /**
   * 正常休眠/合盖/优雅退出时的切片安全回滚，不消耗毒药重试配额 (FIN-09)
   */
  rollbackVideoSegmentProcessing(fileId: string, segmentIndex: number): void {
    const now = Date.now()
    this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'pending',
             attempt_count = CASE WHEN attempt_count > 0 THEN attempt_count - 1 ELSE 0 END,
             updated_at = ?
         WHERE file_fingerprint = ? AND segment_index = ? AND status = 'processing'`
      )
      .run(now, fileId, segmentIndex)
  }

  /**
   * 标记视频片段分析完成 (ISS-37)
   * 若传入 paramsHash，同步回写最新画面提取指纹，防参数升档重提后残留旧指纹。
   */
  markVideoSegmentCompleted(
    fileId: string,
    segmentIndex: number,
    stats: {
      frameCount: number
      visualEmbeddedCount: number
      asrTranscriptChars: number
      paramsHash?: string
    }
  ): void {
    const now = Date.now()
    if (stats.paramsHash) {
      this.db
        .prepare(
          `UPDATE file_video_segments
           SET status = 'completed',
               frame_count = ?,
               visual_embedded_count = ?,
               asr_transcript_chars = ?,
               params_hash = ?,
               error_message = NULL,
               updated_at = ?
           WHERE file_fingerprint = ? AND segment_index = ?`
        )
        .run(
          stats.frameCount,
          stats.visualEmbeddedCount,
          stats.asrTranscriptChars,
          stats.paramsHash,
          now,
          fileId,
          segmentIndex
        )
      return
    }
    this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'completed',
             frame_count = ?,
             visual_embedded_count = ?,
             asr_transcript_chars = ?,
             error_message = NULL,
             updated_at = ?
         WHERE file_fingerprint = ? AND segment_index = ?`
      )
      .run(
        stats.frameCount,
        stats.visualEmbeddedCount,
        stats.asrTranscriptChars,
        now,
        fileId,
        segmentIndex
      )
  }

  /**
   * 获取指定文件的所有切片记录，按序号升序排列 (ISS-49)
   */
  getVideoSegments(fileId: string): Array<{
    id: string
    file_fingerprint: string
    segment_index: number
    start_pts_sec: number
    end_pts_sec: number
    frame_count: number
    visual_embedded_count: number
    asr_transcript_chars: number
    status: 'pending' | 'processing' | 'completed' | 'failed'
    attempt_count: number
    params_hash: string
  }> {
    return this.db
      .prepare(
        'SELECT * FROM file_video_segments WHERE file_fingerprint = ? ORDER BY segment_index ASC'
      )
      .all(fileId) as any[]
  }

  /**
   * 批量预查视频切片覆盖度，单次消除卡片 N+1 查询性能损耗 (FIN-05 / FIN-06)
   */
  getVideoCoverageStatsBatch(fileIds: string[]): Map<string, VideoCoverageStats> {
    const map = new Map<string, VideoCoverageStats>()
    if (!fileIds || fileIds.length === 0) return map

    const placeholders = fileIds.map(() => '?').join(',')
    const rows = this.db
      .prepare(
        `SELECT 
           file_fingerprint,
           COALESCE(MAX(end_pts_sec), 0) AS total_duration_sec,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN (end_pts_sec - start_pts_sec) ELSE 0 END), 0) AS completed_duration_sec,
           MAX(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS has_failed,
           MIN(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS all_completed,
           COUNT(*) AS total_segments
         FROM file_video_segments
         WHERE file_fingerprint IN (${placeholders})
         GROUP BY file_fingerprint`
      )
      .all(...fileIds) as Array<{
      file_fingerprint: string
      total_duration_sec: number
      completed_duration_sec: number
      has_failed: number
      all_completed: number
      total_segments: number
    }>

    for (const r of rows) {
      map.set(r.file_fingerprint, {
        file_id: r.file_fingerprint,
        fileId: r.file_fingerprint,
        total_duration_sec: r.total_duration_sec,
        totalDurationSec: r.total_duration_sec,
        completed_duration_sec: r.completed_duration_sec,
        coveredDurationSec: r.completed_duration_sec,
        has_failed_segments: r.has_failed === 1,
        hasFailedSegments: r.has_failed === 1,
        is_fully_covered: r.total_segments > 0 && r.all_completed === 1,
        isFullyCovered: r.total_segments > 0 && r.all_completed === 1
      })
    }
    return map
  }

  /**
   * 读时派生升维保留接口：已废弃物理 locked 状态迁移 (FIN-01)
   */
  unlockVideoSegments(): number {
    return 0
  }

  /**
   * 读时派生升维保留接口：已废弃物理 locked 状态迁移 (FIN-01)
   */
  lockPendingVideoSegments(_fileId?: string): number {
    return 0
  }

  resetDanglingVideoSegmentsOnStartup(): void {
    const now = Date.now()
    this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'failed', error_message = 'Aborted by daemon restart after max attempts', updated_at = ?
         WHERE status = 'processing' AND attempt_count >= ${MAX_SEGMENT_ATTEMPTS}`
      )
      .run(now)

    this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'pending', updated_at = ?
         WHERE status = 'processing'
           AND (error_message IS NULL OR error_message NOT LIKE '%"budget_structural"%')`
      )
      .run(now)
  }

  /**
   * 查找存在未完成切片（pending 状态）且在工作区中的视频文件 (ISS-60)
   */
  getIncompleteVideoFiles(): Array<{
    fileFingerprint: string
    workspaceId: string
    path: string
    name: string
    size: number
    extension: string
  }> {
    return this.db
      .prepare(
        `SELECT DISTINCT s.file_fingerprint AS fileFingerprint, wf.workspace_id AS workspaceId, wf.path, wf.name, f.size, f.extension
         FROM file_video_segments s
         JOIN workspace_files wf ON s.file_fingerprint = wf.file_fingerprint
         JOIN files f ON s.file_fingerprint = f.file_fingerprint
         WHERE s.status = 'pending'`
      )
      .all() as any[]
  }

  /**
   * JS 侧安全判定 workspace_files.meta 是否被标记清除（兼容历史 recovery_cleared 与独立 video_backfill_cleared）
   * 避免 SQLite json_extract 遇到脏 JSON 时抛出 malformed JSON 异常。
   */
  private isRecoveryClearedMeta(rawMeta: unknown, fileFingerprint: string): boolean {
    if (rawMeta == null || rawMeta === '') return false
    if (typeof rawMeta === 'object') {
      const record = rawMeta as Record<string, unknown>
      return (
        record.recovery_cleared === 1 ||
        record.recovery_cleared === true ||
        record.video_backfill_cleared === 1 ||
        record.video_backfill_cleared === true
      )
    }
    if (typeof rawMeta !== 'string') return false
    try {
      const parsed = JSON.parse(rawMeta) as Record<string, unknown> | null
      return Boolean(
        parsed &&
        (parsed.recovery_cleared === 1 ||
          parsed.recovery_cleared === true ||
          parsed.video_backfill_cleared === 1 ||
          parsed.video_backfill_cleared === true)
      )
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE,
        `[FileVideoMixin] 解析 workspace_files.meta 失败，按未清除处理 (fileFingerprint=${fileFingerprint}):`,
        err
      )
      return false
    }
  }

  /**
   * 查询存在 k >= 1 待补切片且 seg_0 已完成的工作区 ID 列表（Spec §2.3 / §3.5）
   */
  getWorkspaceIdsWithPendingVideoSegments(): number[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT wf.workspace_id AS workspaceId,
                s.file_fingerprint AS fileFingerprint,
                wf.meta AS meta
         FROM file_video_segments s
         JOIN workspace_files wf ON s.file_fingerprint = wf.file_fingerprint
         WHERE s.segment_index >= 1
           AND s.status = 'pending'
           AND EXISTS (
             SELECT 1 FROM file_video_segments s0
             WHERE s0.file_fingerprint = s.file_fingerprint AND s0.segment_index = 0 AND s0.status = 'completed'
           )
         ORDER BY wf.workspace_id ASC`
      )
      .all() as Array<{ workspaceId: number; fileFingerprint: string; meta: unknown }>
    const ids = new Set<number>()
    for (const r of rows) {
      if (this.isRecoveryClearedMeta(r.meta, r.fileFingerprint)) continue
      const id = Number(r.workspaceId)
      if (Number.isFinite(id)) ids.add(id)
    }
    return Array.from(ids).sort((a, b) => a - b)
  }

  /**
   * 查询指定工作区有效时长上限内的待补视频切片（Spec §3.5）：
   * 强制限定 segment_index >= 1 且 seg_0 已 completed，物理免疫失败 seg_0 误跑与超限尾巴死循环。
   */
  getPendingVideoSegmentsForWorkspace(
    workspaceId: number,
    maxStartPtsSec: number
  ): Array<{
    fileFingerprint: string
    segmentIndex: number
    startPtsSec: number
    endPtsSec: number
    paramsHash: string
    workspaceId: number
    path: string
    name: string
  }> {
    const rows = this.db
      .prepare(
        `SELECT s.file_fingerprint AS fileFingerprint,
                s.segment_index AS segmentIndex,
                s.start_pts_sec AS startPtsSec,
                s.end_pts_sec AS endPtsSec,
                s.params_hash AS paramsHash,
                wf.workspace_id AS workspaceId,
                wf.path,
                wf.name,
                wf.meta AS meta
         FROM file_video_segments s
         JOIN workspace_files wf ON s.file_fingerprint = wf.file_fingerprint
         WHERE wf.workspace_id = ?
           AND s.segment_index >= 1
           AND s.status = 'pending'
           AND s.start_pts_sec < ?
           AND EXISTS (
             SELECT 1 FROM file_video_segments s0
             WHERE s0.file_fingerprint = s.file_fingerprint AND s0.segment_index = 0 AND s0.status = 'completed'
           )
         ORDER BY s.file_fingerprint ASC, s.segment_index ASC`
      )
      .all(workspaceId, maxStartPtsSec) as Array<any>
    return rows
      .filter(r => !this.isRecoveryClearedMeta(r.meta, r.fileFingerprint))
      .map(({ meta: _meta, ...rest }) => rest)
  }

  /**
   * 聚合指定工作区有效上限内存在待补/失败切片的视频文件清单（供「待补分析文件」Tab 展示）
   */
  getWorkspacePendingBackfillVideos(
    workspaceId: number,
    effectiveLimitSec: number
  ): Array<{
    workspaceFileId?: number
    fileFingerprint: string
    path: string
    name: string
    smartName?: string | null
    totalElapsedMs?: number | null
    completedSlices: number
    targetSlices: number
    totalSlices: number
    completedDurationSec: number
    targetDurationSec: number
    totalDurationSec: number
    failedSlices: number
  }> {
    const rows = this.db
      .prepare(
        `SELECT
           s.file_fingerprint AS fileFingerprint,
           wf.id AS workspaceFileId,
           wf.path AS path,
           wf.name AS name,
           wf.meta AS meta,
           f.smart_name AS smartName,
           fc.analysis_stats AS analysisStats,
           SUM(CASE WHEN s.start_pts_sec < ? AND s.status = 'completed' THEN 1 ELSE 0 END) AS completedSlices,
           SUM(CASE WHEN s.start_pts_sec < ? THEN 1 ELSE 0 END) AS targetSlices,
           COUNT(*) AS totalSlices,
           COALESCE(SUM(CASE WHEN s.start_pts_sec < ? AND s.status = 'completed' THEN (MIN(s.end_pts_sec, ?) - s.start_pts_sec) ELSE 0 END), 0) AS completedDurationSec,
           COALESCE(SUM(CASE WHEN s.start_pts_sec < ? THEN (MIN(s.end_pts_sec, ?) - s.start_pts_sec) ELSE 0 END), 0) AS targetDurationSec,
           COALESCE(MAX(s.end_pts_sec), 0) AS totalDurationSec,
           SUM(CASE WHEN s.segment_index >= 1 AND s.start_pts_sec < ? AND s.status = 'failed' THEN 1 ELSE 0 END) AS failedSlices,
           SUM(CASE WHEN s.segment_index >= 1 AND s.start_pts_sec < ? AND s.status IN ('pending', 'processing', 'failed') THEN 1 ELSE 0 END) AS actionableSlices
         FROM file_video_segments s
         JOIN workspace_files wf ON s.file_fingerprint = wf.file_fingerprint
         LEFT JOIN files f ON s.file_fingerprint = f.file_fingerprint
         LEFT JOIN file_contents fc ON s.file_fingerprint = fc.file_fingerprint
         WHERE wf.workspace_id = ?
           AND EXISTS (
             SELECT 1 FROM file_video_segments s0
             WHERE s0.file_fingerprint = s.file_fingerprint AND s0.segment_index = 0 AND s0.status = 'completed'
           )
         GROUP BY s.file_fingerprint, wf.id, wf.path, wf.name, wf.meta, f.smart_name, fc.analysis_stats
         HAVING actionableSlices > 0
         ORDER BY wf.name ASC`
      )
      .all(
        effectiveLimitSec,
        effectiveLimitSec,
        effectiveLimitSec,
        effectiveLimitSec,
        effectiveLimitSec,
        effectiveLimitSec,
        effectiveLimitSec,
        effectiveLimitSec,
        workspaceId
      ) as any[]

    return rows
      .filter(r => !this.isRecoveryClearedMeta(r.meta, r.fileFingerprint))
      .map(r => ({
        workspaceFileId: r.workspaceFileId != null ? Number(r.workspaceFileId) : undefined,
        fileFingerprint: r.fileFingerprint,
        path: r.path,
        name: r.name,
        smartName:
          typeof r.smartName === 'string' && r.smartName.trim() ? r.smartName.trim() : null,
        totalElapsedMs: extractAnalysisElapsedMs(r.analysisStats),
        completedSlices: Number(r.completedSlices || 0),
        targetSlices: Number(r.targetSlices || 0),
        totalSlices: Number(r.totalSlices || 0),
        completedDurationSec: Math.max(0, Math.round(Number(r.completedDurationSec || 0))),
        targetDurationSec: Math.max(0, Math.round(Number(r.targetDurationSec || 0))),
        totalDurationSec: Math.max(0, Math.round(Number(r.totalDurationSec || 0))),
        failedSlices: Number(r.failedSlices || 0)
      }))
  }

  /**
   * 仅跳过指定工作区的长视频后台补全（写独立键 meta.video_backfill_cleared，不影响能力恢复页签）
   */
  skipWorkspacePendingVideoBackfill(workspaceId: number, scope: 'all' | 'failed' = 'all'): number {
    const statusCondition =
      scope === 'failed'
        ? "AND s.status = 'failed'"
        : "AND s.status IN ('pending', 'processing', 'failed')"
    const rows = this.db
      .prepare(
        `SELECT DISTINCT wf.id AS id, wf.meta AS meta, s.file_fingerprint AS fileFingerprint
         FROM file_video_segments s
         JOIN workspace_files wf ON s.file_fingerprint = wf.file_fingerprint
         WHERE wf.workspace_id = ?
           AND s.segment_index >= 1
           ${statusCondition}
           AND EXISTS (
             SELECT 1 FROM file_video_segments s0
             WHERE s0.file_fingerprint = s.file_fingerprint AND s0.segment_index = 0 AND s0.status = 'completed'
           )`
      )
      .all(workspaceId) as Array<{ id: number; meta: string | null; fileFingerprint: string }>

    if (rows.length === 0) return 0
    const updStmt = this.db.prepare(`UPDATE workspace_files SET meta = ? WHERE id = ?`)
    const nowIso = new Date().toISOString()
    let skipped = 0
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        if (this.isRecoveryClearedMeta(row.meta, row.fileFingerprint)) continue
        let meta: Record<string, unknown> = {}
        try {
          meta = row.meta ? JSON.parse(row.meta) : {}
        } catch {
          meta = {}
        }
        meta.video_backfill_cleared = true
        meta.video_backfill_cleared_at = nowIso
        updStmt.run(JSON.stringify(meta), row.id)
        skipped += 1
      }
    })
    tx()
    return skipped
  }

  /**
   * 手动插队或手动重试长视频切片时，双清 recovery_cleared 与 video_backfill_cleared 跳过键
   */
  clearVideoBackfillClearedMeta(workspaceId: number, fileFingerprint?: string): number {
    const rows = (
      fileFingerprint
        ? this.db
            .prepare(
              `SELECT id, meta FROM workspace_files WHERE workspace_id = ? AND file_fingerprint = ?`
            )
            .all(workspaceId, fileFingerprint)
        : this.db
            .prepare(`SELECT id, meta FROM workspace_files WHERE workspace_id = ?`)
            .all(workspaceId)
    ) as Array<{ id: number; meta: string | null }>

    if (rows.length === 0) return 0
    const updStmt = this.db.prepare(`UPDATE workspace_files SET meta = ? WHERE id = ?`)
    let cleared = 0
    const tx = this.db.transaction(() => {
      for (const row of rows) {
        if (
          !row.meta ||
          (!row.meta.includes('video_backfill_cleared') && !row.meta.includes('recovery_cleared'))
        ) {
          continue
        }
        let meta: Record<string, unknown> = {}
        try {
          meta = JSON.parse(row.meta)
        } catch {
          continue
        }
        if (
          meta.video_backfill_cleared ||
          meta.recovery_cleared ||
          meta.video_backfill_cleared_at ||
          meta.recovery_cleared_at
        ) {
          delete meta.video_backfill_cleared
          delete meta.video_backfill_cleared_at
          delete meta.recovery_cleared
          delete meta.recovery_cleared_at
          updStmt.run(JSON.stringify(meta), row.id)
          cleared += 1
        }
      }
    })
    tx()
    return cleared
  }

  /**
   * 复位指定工作区有效上限内失败的 k >= 1 切片为 pending 并清零重试计数
   */
  resetFailedVideoSegmentsForWorkspace(workspaceId: number, effectiveLimitSec: number): number {
    const now = Date.now()
    const info = this.db
      .prepare(
        `UPDATE file_video_segments
         SET status = 'pending', attempt_count = 0, error_message = NULL, updated_at = ?
         WHERE segment_index >= 1
           AND status = 'failed'
           AND start_pts_sec < ?
           AND file_fingerprint IN (
             SELECT file_fingerprint FROM workspace_files WHERE workspace_id = ?
           )`
      )
      .run(now, effectiveLimitSec, workspaceId)
    return Number(info?.changes ?? 0)
  }

  /**
   * 抽帧档位升档后，将当前工作区有效上限内指纹失效的 k >= 1 切片重置为 pending 等待重提
   */
  resetUpgradedVideoSegmentsForWorkspace(
    workspaceId: number,
    effectiveLimitSec: number,
    expectedParamsHash: string,
    isReusableFn: (seg: { status?: string; params_hash?: string }, expectedHash: string) => boolean
  ): number {
    const rows = this.db
      .prepare(
        `SELECT s.file_fingerprint, s.segment_index, s.status, s.params_hash
         FROM file_video_segments s
         JOIN workspace_files wf ON s.file_fingerprint = wf.file_fingerprint
         WHERE wf.workspace_id = ?
           AND s.segment_index >= 1
           AND s.status = 'completed'
           AND s.start_pts_sec < ?`
      )
      .all(workspaceId, effectiveLimitSec) as Array<{
      file_fingerprint: string
      segment_index: number
      status: string
      params_hash: string
    }>

    const stale = rows.filter(r => !isReusableFn(r, expectedParamsHash))
    if (stale.length === 0) return 0

    const now = Date.now()
    const stmt = this.db.prepare(
      `UPDATE file_video_segments
       SET status = 'pending', attempt_count = 0, error_message = NULL, updated_at = ?
       WHERE file_fingerprint = ? AND segment_index = ?`
    )
    const tx = this.db.transaction(() => {
      for (const s of stale) {
        stmt.run(now, s.file_fingerprint, s.segment_index)
      }
    })
    tx()
    return stale.length
  }
}
