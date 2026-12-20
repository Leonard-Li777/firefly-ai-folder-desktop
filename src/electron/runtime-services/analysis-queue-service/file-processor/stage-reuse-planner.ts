import path from 'node:path'
import {
  isRendererThumbnailCapable,
  isThumbnailVisualAnalysisCapable
} from '../../filesystem/renderer-thumbnail-extensions'
import {
  LogCategory,
  logger,
  FileCategory,
  getFileCategory,
  computeVideoVisualParamsHash,
  isVideoSegmentReusable
} from '@firefly/shared'
import type {
  AnalysisQueueItem,
  AppliedAnalysisCapabilities,
  StageReuseDecision
} from '@firefly/types'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { isAiStageEnabled, resolveEffectiveAnalysisMode } from '../../../config/analysis-mode'
import { omniClient } from '../../../services/omni-client'
import { decompressText } from '../../../utils/text-compressor'
import {
  computeVisualCapabilityFingerprint,
  type EffectiveWorkspaceAIConfigResult
} from '../../system/workspace-analysis-context'
import { isDegenerateBlankMeta } from './omni-vector-persistence'
import { clearCorruptInputAttemptedEmptyOnDb } from '../../database/database-service'
import { clearCorruptMediaMarkedCache } from './stage-error-handler'

/** 损坏媒体 422 熔断逻辑版本常量（绑定解码/分类逻辑版本，非 App 总版本号；升级时变更以触发自动重测自愈） */
export const CORRUPT_MEDIA_ANALYZER_VERSION = 'corrupt-media-422-v1'

export interface CorruptMediaAttemptedEmptyFields {
  corruptVideoFp?: string
  corruptVideoCode?: string
  corruptVideoVer?: string
  corruptAudioFp?: string
  corruptAudioCode?: string
  corruptAudioVer?: string
}

/**
 * 判断某文件在指定模态（video / audio）上是否命中损坏媒体 422 熔断。
 * `file_fingerprint` 与 `analyzerVer` 必须同时精确匹配；`analyzerVer` 失配视为未熔断以允许版本升级后重入队自愈。
 */
export function isCorruptMediaBreakerActive(
  attemptedEmpty: CorruptMediaAttemptedEmptyFields | undefined,
  fingerprint: string | null | undefined,
  modality: 'video' | 'audio',
  currentAnalyzerVer: string = CORRUPT_MEDIA_ANALYZER_VERSION
): boolean {
  if (!attemptedEmpty || !fingerprint || !currentAnalyzerVer) return false
  if (modality === 'video') {
    return (
      attemptedEmpty.corruptVideoFp === fingerprint &&
      attemptedEmpty.corruptVideoVer === currentAnalyzerVer
    )
  }
  return (
    attemptedEmpty.corruptAudioFp === fingerprint &&
    attemptedEmpty.corruptAudioVer === currentAnalyzerVer
  )
}

const PLAN_CHUNK_SIZE = 256
const MAX_GET_VECTORS_BATCH = 512

/** 仅允许最小测试夹具缺表错误静默降级，SQLITE_BUSY 等真实数据库错误必须显式上报 */
function isNoSuchTableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /no such table/i.test(msg)
}

const OFFICE_COVER_EXTS = new Set([
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.wps',
  '.et',
  '.dps'
])

/** 进程级单调高水位（保证坏 JSON 重置与 ABA 场景下新 epoch 严格大于任意历史代际） */
let processEpochFloor = Date.now()

export function getProcessEpochFloor(): number {
  return processEpochFloor
}

function nextProcessEpochFloor(): number {
  processEpochFloor = Math.max(processEpochFloor + 1, Date.now())
  return processEpochFloor
}

/**
 * 纯 `UPDATE ... RETURNING` 递增 `file_contents.analysis_stats.retag_epoch`（Spec §2.2）。
 *
 * 契约：
 * - 不执行 `INSERT`（新文件在 CPU 段落库前尚未创建 `file_contents` 行，0 行命中返回 `0`，调用方不开启延迟清标）；
 * - 若原列是合法 JSON 对象（`json_valid === 1 && json_type === 'object'`），原地 `json_set` 仅改 `$.retag_epoch`，
 *   100% 保留 `appliedCapabilities` 等其他字段；
 * - 若原列为非空损坏 JSON 或非对象根（如 `'[]'`），先打 `warn` 再重置为 `{ retag_epoch: processEpochFloor }`。
 */
export function bumpRetagEpoch(db: any, fileFingerprint: string): number {
  if (!db || !fileFingerprint) return 0
  const floor = nextProcessEpochFloor()
  try {
    const preRow = db
      .prepare(
        `SELECT analysis_stats,
                json_valid(analysis_stats) AS is_valid,
                json_type(analysis_stats) AS jtype
         FROM file_contents
         WHERE file_fingerprint = ?`
      )
      .get(fileFingerprint) as
      | { analysis_stats?: string | null; is_valid?: number; jtype?: string | null }
      | undefined

    if (!preRow) {
      return 0
    }
    if (
      preRow.analysis_stats !== null &&
      preRow.analysis_stats !== undefined &&
      preRow.analysis_stats !== '' &&
      (preRow.is_valid !== 1 || preRow.jtype !== 'object')
    ) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[retagEpoch] 检测到异常非对象/损坏 analysis_stats，恢复为仅含 processEpochFloor (${floor}) 的对象: fp=${fileFingerprint}, type=${preRow.jtype ?? 'invalid'}`
      )
    }

    const row = db
      .prepare(
        `UPDATE file_contents
         SET analysis_stats = CASE
           WHEN json_valid(analysis_stats) AND json_type(analysis_stats) = 'object'
             THEN json_set(
               analysis_stats,
               '$.retag_epoch',
               MAX(COALESCE(CAST(json_extract(analysis_stats, '$.retag_epoch') AS INTEGER), 0) + 1, ?)
             )
           ELSE json_object('retag_epoch', ?)
         END
         WHERE file_fingerprint = ?
         RETURNING CAST(json_extract(analysis_stats, '$.retag_epoch') AS INTEGER) AS new_epoch`
      )
      .get(floor, floor, fileFingerprint) as { new_epoch?: number } | undefined

    return typeof row?.new_epoch === 'number' && Number.isFinite(row.new_epoch) ? row.new_epoch : 0
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[retagEpoch] bumpRetagEpoch 执行失败: fp=${fileFingerprint}`,
      err
    )
    return 0
  }
}

/**
 * 删项/Abort 守卫（双表职责拆分）：仅当 `analysis_queue` 中无其他活跃同指纹任务时递增全局 `retag_epoch`，
 * 避免工作区 A 删项或取消误杀同指纹工作区 B。
 */
export function bumpRetagEpochIfNoActiveTask(db: any, fileFingerprint: string): number {
  if (!db || !fileFingerprint) return 0
  try {
    const activeRow = db
      .prepare(
        `SELECT 1 AS hit
         FROM analysis_queue aq
         JOIN workspace_files wf ON wf.id = aq.item_id
         WHERE aq.item_type = 'file'
           AND wf.file_fingerprint = ?
           AND aq.status IN ('pending', 'analyzing', 'processing')
         LIMIT 1`
      )
      .get(fileFingerprint) as { hit?: number } | undefined
    if (activeRow?.hit === 1) {
      return 0
    }
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[retagEpoch] 查询同指纹活跃任务失败（保守继续 bump）: fp=${fileFingerprint}`,
      err
    )
  }
  return bumpRetagEpoch(db, fileFingerprint)
}

/** `workspace_files` 存在性检查：确认该指纹文件尚未从全仓彻底删除 */
export function hasAnyWorkspaceFileRef(db: any, fileFingerprint: string): boolean {
  if (!db || !fileFingerprint) return false
  try {
    const row = db
      .prepare('SELECT EXISTS(SELECT 1 FROM workspace_files WHERE file_fingerprint = ?) AS has_ws')
      .get(fileFingerprint) as { has_ws?: number } | undefined
    return row?.has_ws === 1
  } catch (err) {
    if (!isNoSuchTableError(err)) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[StageReusePlanner] hasAnyWorkspaceFileRef 查询异常: fp=${fileFingerprint}`,
        err
      )
    }
    return false
  }
}

/** 事务内严格代际与引用双验：`expectedEpoch > 0 && currentEpoch === expectedEpoch && has_ws === 1` */
export function validateRetagEpochStrict(
  db: any,
  fileFingerprint: string,
  expectedEpoch: number
): boolean {
  if (!db || !fileFingerprint || !Number.isFinite(expectedEpoch) || expectedEpoch <= 0) {
    return false
  }
  try {
    const row = db
      .prepare(
        `SELECT
           CAST(json_extract(fc.analysis_stats, '$.retag_epoch') AS INTEGER) AS cur_epoch,
           EXISTS(SELECT 1 FROM workspace_files wf WHERE wf.file_fingerprint = ?) AS has_ws
         FROM file_contents fc
         WHERE fc.file_fingerprint = ?
           AND json_valid(fc.analysis_stats)
           AND json_type(fc.analysis_stats) = 'object'`
      )
      .get(fileFingerprint, fileFingerprint) as
      | { cur_epoch?: number | null; has_ws?: number }
      | undefined
    if (!row || row.has_ws !== 1) return false
    return row.cur_epoch === expectedEpoch
  } catch (err) {
    if (!isNoSuchTableError(err)) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[StageReusePlanner] validateRetagEpochStrict 查询异常: fp=${fileFingerprint}`,
        err
      )
    }
    return false
  }
}

function ocrRank(size?: string): number {
  return size === 'small' ? 2 : size === 'tiny' ? 1 : 0
}

export function resolveTargetProfileAndDim(): { profile: string; targetDim: number } {
  const profile =
    ConfigOrchestrator.getInstance().getValue<string>('AI_EMBEDDING_PROFILE') || 'gemma_unified'
  const targetDim =
    profile === 'gemma_unified' || profile.includes('gemma')
      ? (ConfigOrchestrator.getInstance().getValue<number>('EMBEDDING_MRL_DIMENSION') ?? 512)
      : 384
  return { profile, targetDim }
}

interface ContentCandidateRow {
  file_fingerprint: string
  path: string
  is_analyzed?: number
  thumbnail_path?: string | null
  content_len?: number | null
  content_raw_head?: number | null
  ocr_len?: number | null
  ocr_raw_head?: number | null
  lrc_len?: number | null
  lrc_raw_head?: number | null
  asr_len?: number | null
  asr_raw_head?: number | null
  content?: Buffer | string | null
  ocr?: Buffer | string | null
  lrc?: Buffer | string | null
  asr?: Buffer | string | null
  exif?: Buffer | string | null
  analysis_stats?: string | null
}

/** 极小 BLOB 二次精确复核阈值（字节）：<=16B 可能为纯空白串或历史裸 deflateSync("") */
const TINY_BLOB_RECHECK_MAX_BYTES = 16

type PresenceField = 'content' | 'ocr' | 'lrc' | 'asr'

/**
 * 第一级无解压存在性判定：
 * - 返回 'empty'：NULL / 0 字节 / 历史 1 字节 [0x00] 空头；
 * - 返回 'non_empty'：长度 > 16 字节（零大 BLOB 传输、零 decompressText）；
 * - 返回 'recheck'：1 <= len <= 16 且非 [0x00] 单字节，需二次拉取该极小列精确复核。
 */
function classifyBlobPresence(
  len: number | null | undefined,
  rawHead: number | null | undefined
): 'empty' | 'non_empty' | 'recheck' {
  const n = typeof len === 'number' ? len : 0
  if (n === 0 || (rawHead === 1 && n === 1)) return 'empty'
  if (n > TINY_BLOB_RECHECK_MAX_BYTES) return 'non_empty'
  return 'recheck'
}

function resolveFieldPresence(
  row: ContentCandidateRow | undefined,
  field: PresenceField,
  recheckedMap?: Map<string, boolean>,
  fp?: string
): boolean {
  if (!row) return false
  const len = row[`${field}_len`]
  const rawHead = row[`${field}_raw_head`]
  if (len !== undefined) {
    const cls = classifyBlobPresence(len, rawHead)
    if (cls === 'empty') return false
    if (cls === 'non_empty') return true
    if (recheckedMap && fp) {
      return recheckedMap.get(`${fp}:${field}`) === true
    }
  }
  return safeDecompress(row[field]).length > 0
}

function safeDecompress(val: Buffer | string | null | undefined): string {
  if (!val) return ''
  try {
    return decompressText(val as any).trim()
  } catch {
    return ''
  }
}

function parseAnalysisStatsSafe(raw: string | null | undefined): {
  analysisStage: number
  appliedCapabilities?: Partial<AppliedAnalysisCapabilities>
  attemptedEmpty?: {
    fileFingerprint?: string
    ocrModelSize?: 'tiny' | 'small'
    asrDurationSec?: number
    ocrEmpty?: boolean
    asrEmpty?: boolean
    visualEmpty?: boolean
    visualEmptyFp?: string
    corruptVideoFp?: string
    corruptVideoCode?: string
    corruptVideoVer?: string
    corruptAudioFp?: string
    corruptAudioCode?: string
    corruptAudioVer?: string
  }
} {
  if (!raw) return { analysisStage: 0 }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { analysisStage: 0 }
    }
    return {
      analysisStage:
        typeof parsed.analysis_stage === 'number' && Number.isFinite(parsed.analysis_stage)
          ? parsed.analysis_stage
          : 0,
      appliedCapabilities:
        parsed.appliedCapabilities && typeof parsed.appliedCapabilities === 'object'
          ? parsed.appliedCapabilities
          : undefined,
      attemptedEmpty:
        parsed.attempted_empty && typeof parsed.attempted_empty === 'object'
          ? parsed.attempted_empty
          : undefined
    }
  } catch {
    return { analysisStage: 0 }
  }
}

function hasVisualOrNsfwCapabilitySatisfied(
  category: FileCategory,
  applied: Partial<AppliedAnalysisCapabilities> | undefined,
  effectiveConfig: EffectiveWorkspaceAIConfigResult,
  hasVisualOrFusedTagRel: boolean,
  hasContentRatingInExif: boolean,
  videoCorruptBroken = false
): string[] {
  const reasons: string[] = []
  const needsVisualCheck =
    category === FileCategory.IMAGE ||
    (category === FileCategory.VIDEO &&
      effectiveConfig.capabilities.videoVisualAnalysisEnabled &&
      !videoCorruptBroken)
  if (!needsVisualCheck) return reasons

  if (applied?.visualTagsApplied === false) {
    reasons.push('missing_visual_tags')
  } else if (applied?.visualTagsApplied === undefined && !hasVisualOrFusedTagRel) {
    reasons.push('missing_visual_tags')
  }

  if (effectiveConfig.capabilities.nsfwEffectivelyEnabled) {
    if (applied?.nsfwApplied === false) {
      reasons.push('missing_nsfw_perception')
    } else if (applied?.nsfwApplied === undefined && !hasContentRatingInExif) {
      reasons.push('missing_nsfw_perception')
    }
  }
  return reasons
}

/**
 * 计算视频有效分析时长上限（秒）：`Math.min(entitlementLimit, configuredLimit)`。
 * 未配置或 <= 0 的维度视为无上限（Infinity），避免误伤窗口外超限尾巴触发免费版/配置上限死循环。
 */
export function resolveEffectiveVideoLimitSec(
  effectiveConfig: EffectiveWorkspaceAIConfigResult
): number {
  const params = effectiveConfig.effectiveParams as Record<string, any>
  const configuredRaw = params?.videoAnalyzeDurationSec
  const entitlementRaw = params?.videoMaxAnalyzeSec
  const configuredLimit =
    typeof configuredRaw === 'number' && Number.isFinite(configuredRaw) && configuredRaw > 0
      ? configuredRaw
      : Number.POSITIVE_INFINITY
  const entitlementLimit =
    typeof entitlementRaw === 'number' && Number.isFinite(entitlementRaw) && entitlementRaw > 0
      ? entitlementRaw
      : Number.POSITIVE_INFINITY
  return Math.min(entitlementLimit, configuredLimit)
}

function buildFreshDecision(
  fingerprint: string | undefined,
  missingReasons: string[]
): StageReuseDecision {
  return {
    action: 'fresh_cpu_and_ai',
    skipCpu: false,
    ...(fingerprint ? { fingerprint } : {}),
    missingReasons,
    clearableTagGroups: ['fact', 'fused', 'visual'],
    preservedTagGroups: ['user']
  }
}

function buildReuseDecision(
  fingerprint: string,
  effectiveConfig: EffectiveWorkspaceAIConfigResult
): StageReuseDecision {
  const mode = effectiveConfig.effectiveParams.analysisMode ?? resolveEffectiveAnalysisMode()
  if (isAiStageEnabled(mode)) {
    return {
      action: 'reuse_cpu_refresh_ai',
      skipCpu: true,
      fingerprint,
      missingReasons: [],
      clearableTagGroups: ['ai'],
      preservedTagGroups: ['fact', 'fused', 'visual', 'user']
    }
  }
  return {
    action: 'reuse_cpu_resume_ai',
    skipCpu: true,
    fingerprint,
    missingReasons: [],
    clearableTagGroups: [],
    preservedTagGroups: ['fact', 'fused', 'visual', 'user', 'ai']
  }
}

/**
 * Stage 2/3 增量复用规划器（Spec §2.2 / §3.2）：
 * - `planBatch`：按至多 256 个队列项单次 SQLite 联查 + <=512 key `omniClient.getVectors` 批量探活；
 * - 统一 Stage 2 完备性判据（含 `file_video_segments` `seg_0` `analysis_degraded` 拦截、`[fp, ${fp}:tc0]` 探活、
 *   `appliedCapabilities` 的 `ocrSize` / `embeddingProfile` / `visualTagsApplied` / `nsfwApplied` 校验）。
 */
export class StageReusePlanner {
  static async planBatch(
    db: any,
    workspaceId: number,
    items: ReadonlyArray<AnalysisQueueItem>,
    effectiveConfig: EffectiveWorkspaceAIConfigResult
  ): Promise<Map<number, StageReuseDecision>> {
    const out = new Map<number, StageReuseDecision>()
    if (!db || items.length === 0) return out

    const slice = items.slice(0, PLAN_CHUNK_SIZE)
    const reuseEnabled = effectiveConfig.effectiveParams.reuseBasicAnalysisData
    const paths = slice.map(it => (it as any).file_path || it.path).filter(Boolean)
    if (paths.length === 0) {
      for (const it of slice) out.set(it.id, buildFreshDecision(undefined, ['missing_path']))
      return out
    }

    const rowByPath = new Map<string, ContentCandidateRow>()
    try {
      const placeholders = paths.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT wf.path, wf.file_fingerprint, wf.is_analyzed, wf.thumbnail_path,
                  COALESCE(length(fc.content), 0) AS content_len,
                  CASE WHEN fc.content IS NOT NULL AND hex(substr(fc.content, 1, 1)) = '00' THEN 1 ELSE 0 END AS content_raw_head,
                  COALESCE(length(fc.ocr), 0) AS ocr_len,
                  CASE WHEN fc.ocr IS NOT NULL AND hex(substr(fc.ocr, 1, 1)) = '00' THEN 1 ELSE 0 END AS ocr_raw_head,
                  COALESCE(length(fc.lrc), 0) AS lrc_len,
                  CASE WHEN fc.lrc IS NOT NULL AND hex(substr(fc.lrc, 1, 1)) = '00' THEN 1 ELSE 0 END AS lrc_raw_head,
                  COALESCE(length(fc.asr), 0) AS asr_len,
                  CASE WHEN fc.asr IS NOT NULL AND hex(substr(fc.asr, 1, 1)) = '00' THEN 1 ELSE 0 END AS asr_raw_head,
                  fc.analysis_stats
           FROM workspace_files wf
           LEFT JOIN file_contents fc ON fc.file_fingerprint = wf.file_fingerprint
           WHERE wf.workspace_id = ? AND wf.path IN (${placeholders})`
        )
        .all(workspaceId, ...paths) as ContentCandidateRow[]
      for (const r of rows) {
        if (r.path) rowByPath.set(r.path, r)
      }
    } catch (err) {
      if (!isNoSuchTableError(err)) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[StageReusePlanner] 批量联查基础数据失败，中止本批规划以防误判重跑:',
          err
        )
        throw err
      }
    }

    const fps = Array.from(
      new Set(
        Array.from(rowByPath.values())
          .map(r => r.file_fingerprint)
          .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0)
      )
    )

    // 批量查询视频切片/段落与视觉/融合标签历史兜底
    const videoChunksByFp = new Map<string, any[]>()
    const segmentsByFp = new Map<string, any[]>()
    const visualOrFusedFpSet = new Set<string>()

    if (fps.length > 0) {
      const fpPlaceholders = fps.map(() => '?').join(',')
      try {
        const chunkRows = db
          .prepare(
            `SELECT file_fingerprint, chunk_index, sampling_interval_seconds, start_sec, end_sec, meta
             FROM file_video_chunks
             WHERE file_fingerprint IN (${fpPlaceholders})
             ORDER BY chunk_index ASC`
          )
          .all(...fps) as any[]
        for (const cr of chunkRows) {
          const list = videoChunksByFp.get(cr.file_fingerprint) ?? []
          list.push(cr)
          videoChunksByFp.set(cr.file_fingerprint, list)
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[StageReusePlanner] 批量查询 file_video_chunks 失败，中止本批规划以防误判重跑:',
            err
          )
          throw err
        }
      }

      try {
        const segRows = db
          .prepare(
            `SELECT file_fingerprint, segment_index, start_pts_sec, end_pts_sec, frame_count,
                    visual_embedded_count, status, params_hash, error_message
             FROM file_video_segments
             WHERE file_fingerprint IN (${fpPlaceholders})
             ORDER BY segment_index ASC`
          )
          .all(...fps) as any[]
        for (const sr of segRows) {
          const list = segmentsByFp.get(sr.file_fingerprint) ?? []
          list.push(sr)
          segmentsByFp.set(sr.file_fingerprint, list)
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[StageReusePlanner] 批量查询 file_video_segments 失败，中止本批规划以防误判重跑:',
            err
          )
          throw err
        }
      }

      try {
        const relRows = db
          .prepare(
            `SELECT DISTINCT file_fingerprint
             FROM file_tag_relations
             WHERE file_fingerprint IN (${fpPlaceholders})
               AND tag_group IN ('visual', 'fused')`
          )
          .all(...fps) as Array<{ file_fingerprint: string }>
        for (const rr of relRows) {
          visualOrFusedFpSet.add(rr.file_fingerprint)
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[StageReusePlanner] 批量查询 file_tag_relations 失败，中止本批规划以防误判重跑:',
            err
          )
          throw err
        }
      }
    }

    // 第二级按需极小列（1..16B）精确复核 + 极少数历史图片/视频行按需拉取 exif
    const tinyRecheckFps = new Set<string>()
    const exifNeededFps = new Set<string>()
    const recheckedPresence = new Map<string, boolean>()
    const exifByFp = new Map<string, Buffer | string | null>()

    for (const item of slice) {
      const p = (item as any).file_path || item.path
      const row = p ? rowByPath.get(p) : undefined
      const fp = row?.file_fingerprint
      if (!row || !fp) continue

      const fields: PresenceField[] = ['content', 'ocr', 'lrc', 'asr']
      for (const field of fields) {
        if (classifyBlobPresence(row[`${field}_len`], row[`${field}_raw_head`]) === 'recheck') {
          tinyRecheckFps.add(fp)
          break
        }
      }

      const category = getFileCategory(p)
      if (
        (category === FileCategory.IMAGE ||
          (category === FileCategory.VIDEO &&
            effectiveConfig.capabilities.videoVisualAnalysisEnabled)) &&
        effectiveConfig.capabilities.nsfwEffectivelyEnabled
      ) {
        const parsed = parseAnalysisStatsSafe(row.analysis_stats)
        if (parsed.appliedCapabilities?.nsfwApplied === undefined) {
          exifNeededFps.add(fp)
        }
      }
    }

    if (tinyRecheckFps.size > 0) {
      const list = Array.from(tinyRecheckFps)
      const ph = list.map(() => '?').join(',')
      try {
        const tinyRows = db
          .prepare(
            `SELECT file_fingerprint,
                    CASE WHEN length(content) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN content ELSE NULL END AS content,
                    CASE WHEN length(ocr) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN ocr ELSE NULL END AS ocr,
                    CASE WHEN length(lrc) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN lrc ELSE NULL END AS lrc,
                    CASE WHEN length(asr) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN asr ELSE NULL END AS asr
             FROM file_contents
             WHERE file_fingerprint IN (${ph})`
          )
          .all(...list) as Array<{
          file_fingerprint: string
          content?: Buffer | string | null
          ocr?: Buffer | string | null
          lrc?: Buffer | string | null
          asr?: Buffer | string | null
        }>
        for (const tr of tinyRows) {
          if (tr.content != null) {
            recheckedPresence.set(
              `${tr.file_fingerprint}:content`,
              safeDecompress(tr.content).length > 0
            )
          }
          if (tr.ocr != null) {
            recheckedPresence.set(`${tr.file_fingerprint}:ocr`, safeDecompress(tr.ocr).length > 0)
          }
          if (tr.lrc != null) {
            recheckedPresence.set(`${tr.file_fingerprint}:lrc`, safeDecompress(tr.lrc).length > 0)
          }
          if (tr.asr != null) {
            recheckedPresence.set(`${tr.file_fingerprint}:asr`, safeDecompress(tr.asr).length > 0)
          }
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[StageReusePlanner] 极小 BLOB 二次复核失败:',
            err
          )
          throw err
        }
      }
    }

    if (exifNeededFps.size > 0) {
      const list = Array.from(exifNeededFps)
      const ph = list.map(() => '?').join(',')
      try {
        const exifRows = db
          .prepare(
            `SELECT file_fingerprint, exif FROM file_contents WHERE file_fingerprint IN (${ph})`
          )
          .all(...list) as Array<{ file_fingerprint: string; exif?: Buffer | string | null }>
        for (const er of exifRows) {
          exifByFp.set(er.file_fingerprint, er.exif ?? null)
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[StageReusePlanner] 按需查询历史 exif 失败:',
            err
          )
          throw err
        }
      }
    }

    const { profile, targetDim } = resolveTargetProfileAndDim()
    const probeKeysSet = new Set<string>()
    for (const item of slice) {
      const p = (item as any).file_path || item.path
      const row = rowByPath.get(p)
      const fp = row?.file_fingerprint
      if (!fp) continue
      const category = getFileCategory(p)
      if (category === FileCategory.VIDEO) {
        const chunks = videoChunksByFp.get(fp)
        if (chunks && chunks.length > 0) {
          const firstNonBlank = chunks.find(c => !isDegenerateBlankMeta(c.meta))
          if (firstNonBlank) {
            probeKeysSet.add(`${fp}:c${firstNonBlank.chunk_index ?? 0}`)
          }
        }
      } else {
        probeKeysSet.add(fp)
        if (
          category === FileCategory.DOCUMENT ||
          category === FileCategory.TEXT ||
          category === FileCategory.CODE
        ) {
          probeKeysSet.add(`${fp}:tc0`)
        }
      }
    }

    const presentVectorKeys = new Set<string>()
    const allProbeKeys = Array.from(probeKeysSet)
    let vectorProbeErrored = false
    for (let i = 0; i < allProbeKeys.length; i += MAX_GET_VECTORS_BATCH) {
      const batchKeys = allProbeKeys.slice(i, i + MAX_GET_VECTORS_BATCH)
      try {
        const res = omniClient.checkVectorsExist
          ? await omniClient.checkVectorsExist(batchKeys, targetDim, 10000)
          : await omniClient.getVectors(batchKeys, targetDim, 10000)
        if (!res || !Array.isArray(res.vectors)) {
          vectorProbeErrored = true
        } else {
          for (const v of res.vectors) {
            if (v?.fileFingerprint) presentVectorKeys.add(v.fileFingerprint)
          }
        }
      } catch (err) {
        vectorProbeErrored = true
        logger.warn(LogCategory.ANALYSIS_QUEUE, '[StageReusePlanner] 批量向量探活异常:', err)
      }
    }

    for (const item of slice) {
      const p = (item as any).file_path || item.path
      const row = p ? rowByPath.get(p) : undefined
      const fp = row?.file_fingerprint
      if (!fp) {
        out.set(item.id, buildFreshDecision(undefined, ['no_fingerprint']))
        continue
      }

      // 用户手动重分析时，幂等清除 file_contents.analysis_stats 中的 6 个损坏媒体熔断键与进程内去重缓存
      if (item.forceReanalyze === true) {
        try {
          clearCorruptInputAttemptedEmptyOnDb(db, fp)
          clearCorruptMediaMarkedCache(fp)
        } catch (clearErr) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[StageReusePlanner] 手动重分析清除损坏媒体熔断标记失败 (fp=${fp}):`,
            clearErr
          )
        }
      }

      const parsedStats = parseAnalysisStatsSafe(row?.analysis_stats)
      if (parsedStats.analysisStage < 2) {
        out.set(item.id, buildFreshDecision(fp, ['stage_below_2']))
        continue
      }

      // 重新分析（用户点击重新分析 forceReanalyze === true，或已分析文件再次入队 row.is_analyzed === 1）：
      // 严禁整体跳过 Stage 2（skipCpu 必须为 false），必须进入 Stage 2 重新执行标签提取；
      // 「重新分析时复用数据」开关仅在 Stage 2 内部跳过文件内容萃取，不跳过标签/命名/描述生成。
      if (item.forceReanalyze === true || row?.is_analyzed === 1) {
        out.set(
          item.id,
          buildFreshDecision(fp, [
            item.forceReanalyze === true ? 'force_reanalyze' : 'already_analyzed_requeue'
          ])
        )
        continue
      }

      if (!reuseEnabled) {
        // 走到此处已通过上方重新分析守卫（forceReanalyze !== true && is_analyzed !== 1），直接复用已有 Stage >= 2 数据
        out.set(item.id, buildReuseDecision(fp, effectiveConfig))
        continue
      }

      const missingReasons = evaluateRowCompleteness({
        filePath: p,
        fingerprint: fp,
        row: exifByFp.has(fp) ? { ...row, exif: exifByFp.get(fp) } : row,
        recheckedPresence,
        parsedStats,
        videoChunks: videoChunksByFp.get(fp),
        segments: segmentsByFp.get(fp),
        presentVectorKeys,
        vectorProbeErrored,
        hasVisualOrFusedTagRel: visualOrFusedFpSet.has(fp),
        currentProfile: profile,
        effectiveConfig
      })

      if (missingReasons.length > 0) {
        out.set(item.id, buildFreshDecision(fp, missingReasons))
      } else {
        out.set(item.id, buildReuseDecision(fp, effectiveConfig))
      }
    }

    return out
  }

  static async checkSingleCompleteness(
    db: any,
    workspaceId: number,
    filePath: string,
    effectiveConfig: EffectiveWorkspaceAIConfigResult,
    fingerprint?: string,
    analyzerVer: string = CORRUPT_MEDIA_ANALYZER_VERSION
  ): Promise<{ isComplete: boolean; missingReasons: string[] }> {
    if (!fingerprint) {
      return { isComplete: false, missingReasons: ['no_fingerprint'] }
    }
    const fakeItem = {
      id: 0,
      workspaceId,
      path: filePath,
      name: path.basename(filePath)
    } as AnalysisQueueItem
    const row = db
      .prepare(
        `SELECT wf.path, wf.file_fingerprint, wf.is_analyzed, wf.thumbnail_path,
                COALESCE(length(fc.content), 0) AS content_len,
                CASE WHEN fc.content IS NOT NULL AND hex(substr(fc.content, 1, 1)) = '00' THEN 1 ELSE 0 END AS content_raw_head,
                COALESCE(length(fc.ocr), 0) AS ocr_len,
                CASE WHEN fc.ocr IS NOT NULL AND hex(substr(fc.ocr, 1, 1)) = '00' THEN 1 ELSE 0 END AS ocr_raw_head,
                COALESCE(length(fc.lrc), 0) AS lrc_len,
                CASE WHEN fc.lrc IS NOT NULL AND hex(substr(fc.lrc, 1, 1)) = '00' THEN 1 ELSE 0 END AS lrc_raw_head,
                COALESCE(length(fc.asr), 0) AS asr_len,
                CASE WHEN fc.asr IS NOT NULL AND hex(substr(fc.asr, 1, 1)) = '00' THEN 1 ELSE 0 END AS asr_raw_head,
                fc.analysis_stats
         FROM workspace_files wf
         LEFT JOIN file_contents fc ON fc.file_fingerprint = ?
         WHERE wf.workspace_id = ? AND wf.path = ?`
      )
      .get(fingerprint, workspaceId, filePath) as ContentCandidateRow | undefined

    const effectiveRow: ContentCandidateRow = row
      ? { ...row, file_fingerprint: row.file_fingerprint || fingerprint, path: filePath }
      : { file_fingerprint: fingerprint, path: filePath }

    const parsedStats = parseAnalysisStatsSafe(effectiveRow.analysis_stats)
    const category = getFileCategory(filePath)
    const { profile, targetDim } = resolveTargetProfileAndDim()

    const recheckedPresence = new Map<string, boolean>()
    const needsTinyRecheck = (['content', 'ocr', 'lrc', 'asr'] as PresenceField[]).some(
      f =>
        classifyBlobPresence(effectiveRow[`${f}_len`], effectiveRow[`${f}_raw_head`]) === 'recheck'
    )
    if (needsTinyRecheck) {
      try {
        const tr = db
          .prepare(
            `SELECT CASE WHEN length(content) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN content ELSE NULL END AS content,
                    CASE WHEN length(ocr) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN ocr ELSE NULL END AS ocr,
                    CASE WHEN length(lrc) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN lrc ELSE NULL END AS lrc,
                    CASE WHEN length(asr) BETWEEN 1 AND ${TINY_BLOB_RECHECK_MAX_BYTES} THEN asr ELSE NULL END AS asr
             FROM file_contents WHERE file_fingerprint = ?`
          )
          .get(fingerprint) as any
        if (tr) {
          for (const f of ['content', 'ocr', 'lrc', 'asr'] as PresenceField[]) {
            if (tr[f] != null) {
              recheckedPresence.set(`${fingerprint}:${f}`, safeDecompress(tr[f]).length > 0)
            }
          }
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[StageReusePlanner] 单项极小 BLOB 二次复核失败: fp=${fingerprint}`,
            err
          )
        }
      }
    }

    if (
      (category === FileCategory.IMAGE ||
        (category === FileCategory.VIDEO &&
          effectiveConfig.capabilities.videoVisualAnalysisEnabled)) &&
      effectiveConfig.capabilities.nsfwEffectivelyEnabled &&
      parsedStats.appliedCapabilities?.nsfwApplied === undefined
    ) {
      try {
        const exifRow = db
          .prepare('SELECT exif FROM file_contents WHERE file_fingerprint = ?')
          .get(fingerprint) as { exif?: Buffer | string | null } | undefined
        if (exifRow?.exif != null) {
          effectiveRow.exif = exifRow.exif
        }
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[StageReusePlanner] 单项按需查询 exif 失败: fp=${fingerprint}`,
            err
          )
        }
      }
    }

    let videoChunks: any[] | undefined
    let segments: any[] | undefined
    let hasVisualOrFusedTagRel = false

    if (category === FileCategory.VIDEO) {
      try {
        videoChunks = db
          .prepare(
            'SELECT chunk_index, sampling_interval_seconds, start_sec, end_sec, meta FROM file_video_chunks WHERE file_fingerprint = ? ORDER BY chunk_index ASC'
          )
          .all(fingerprint) as any[]
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[StageReusePlanner] 单项查询 file_video_chunks 失败: fp=${fingerprint}`,
            err
          )
        }
      }
      try {
        segments = db
          .prepare(
            'SELECT segment_index, start_pts_sec, end_pts_sec, frame_count, visual_embedded_count, status, params_hash, error_message FROM file_video_segments WHERE file_fingerprint = ? ORDER BY segment_index ASC'
          )
          .all(fingerprint) as any[]
      } catch (err) {
        if (!isNoSuchTableError(err)) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[StageReusePlanner] 单项查询 file_video_segments 失败: fp=${fingerprint}`,
            err
          )
        }
      }
    }

    try {
      const hit = db
        .prepare(
          `SELECT 1 AS hit FROM file_tag_relations WHERE file_fingerprint = ? AND tag_group IN ('visual', 'fused') LIMIT 1`
        )
        .get(fingerprint) as { hit?: number } | undefined
      hasVisualOrFusedTagRel = hit?.hit === 1
    } catch (err) {
      if (!isNoSuchTableError(err)) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[StageReusePlanner] 单项查询 file_tag_relations 失败: fp=${fingerprint}`,
          err
        )
      }
    }

    const probeKeys: string[] = []
    if (category === FileCategory.VIDEO) {
      if (videoChunks && videoChunks.length > 0) {
        const firstNonBlank = videoChunks.find(c => !isDegenerateBlankMeta(c.meta))
        if (firstNonBlank) {
          probeKeys.push(`${fingerprint}:c${firstNonBlank.chunk_index ?? 0}`)
        }
      }
    } else {
      probeKeys.push(fingerprint)
      if (
        category === FileCategory.DOCUMENT ||
        category === FileCategory.TEXT ||
        category === FileCategory.CODE
      ) {
        probeKeys.push(`${fingerprint}:tc0`)
      }
    }

    const presentVectorKeys = new Set<string>()
    let vectorProbeErrored = false
    if (probeKeys.length > 0) {
      try {
        const res = omniClient.checkVectorsExist
          ? await omniClient.checkVectorsExist(probeKeys, targetDim, 10000)
          : await omniClient.getVectors(probeKeys, targetDim, 10000)
        if (!res || !Array.isArray(res.vectors)) {
          vectorProbeErrored = true
        } else {
          for (const v of res.vectors) {
            if (v?.fileFingerprint) presentVectorKeys.add(v.fileFingerprint)
          }
        }
      } catch (err) {
        vectorProbeErrored = true
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[StageReusePlanner] 单项向量探活异常: fp=${fingerprint}`,
          err
        )
      }
    }

    void fakeItem
    const missingReasons = evaluateRowCompleteness({
      filePath,
      fingerprint,
      row: effectiveRow,
      recheckedPresence,
      parsedStats,
      videoChunks,
      segments,
      presentVectorKeys,
      vectorProbeErrored,
      hasVisualOrFusedTagRel,
      currentProfile: profile,
      effectiveConfig,
      analyzerVer
    })

    return {
      isComplete: missingReasons.length === 0,
      missingReasons
    }
  }
}

function evaluateRowCompleteness(ctx: {
  filePath: string
  fingerprint: string
  row: ContentCandidateRow | undefined
  recheckedPresence?: Map<string, boolean>
  parsedStats: ReturnType<typeof parseAnalysisStatsSafe>
  videoChunks: any[] | undefined
  segments?: any[]
  presentVectorKeys: Set<string>
  vectorProbeErrored: boolean
  hasVisualOrFusedTagRel: boolean
  currentProfile: string
  effectiveConfig: EffectiveWorkspaceAIConfigResult
  analyzerVer?: string
}): string[] {
  const {
    filePath,
    fingerprint,
    row,
    recheckedPresence,
    parsedStats,
    videoChunks,
    segments,
    presentVectorKeys,
    vectorProbeErrored,
    hasVisualOrFusedTagRel,
    currentProfile,
    effectiveConfig,
    analyzerVer = CORRUPT_MEDIA_ANALYZER_VERSION
  } = ctx

  const missingReasons: string[] = []
  const category = getFileCategory(filePath)
  const applied = parsedStats.appliedCapabilities
  const attemptedEmpty = parsedStats.attemptedEmpty
  const videoCorruptBroken = isCorruptMediaBreakerActive(
    attemptedEmpty,
    fingerprint,
    'video',
    analyzerVer
  )
  const audioCorruptBroken = isCorruptMediaBreakerActive(
    attemptedEmpty,
    fingerprint,
    'audio',
    analyzerVer
  )

  // 嵌入档位切换立即判失效，禁止永久继承旧 embeddingProfile 能力
  if (applied?.embeddingProfile && applied.embeddingProfile !== currentProfile) {
    missingReasons.push('embedding_profile_changed')
  }

  // OCR 档位升格 (tiny -> small) 时仅图片触发重跑覆写，不误伤纯文本文档
  if (
    category === FileCategory.IMAGE &&
    effectiveConfig.effectiveParams.enableImageOcr &&
    applied?.ocrSize &&
    ocrRank(effectiveConfig.effectiveParams.ocrModelSize) > ocrRank(applied.ocrSize)
  ) {
    missingReasons.push('ocr_model_upgraded')
  }

  if (category === FileCategory.VIDEO) {
    // S6.1 损坏媒体分模态 422 熔断：视频模态命中熔断时仅跳过视频 3 项（chunks / vectors / segments），不误杀完好音轨 ASR
    if (!videoCorruptBroken) {
      if (!videoChunks || videoChunks.length === 0) {
        missingReasons.push('missing_video_chunks')
      } else {
        const firstChunk = videoChunks[0]
        const recordedInterval = firstChunk.sampling_interval_seconds ?? 1.0
        const isShotBased = recordedInterval <= 0
        const expectedSpan = Math.min(16, Math.max(4, recordedInterval * 2))
        const firstSpan = (firstChunk.end_sec ?? 0) - (firstChunk.start_sec ?? 0)
        const isSpanOutdated =
          !isShotBased &&
          videoChunks.length > 1 &&
          Math.abs(firstSpan - expectedSpan) >= 0.5 &&
          Math.abs(firstSpan - 4.0) >= 0.5
        if (isSpanOutdated) {
          missingReasons.push(`video_chunk_span_outdated_${firstSpan}_vs_${expectedSpan}`)
        } else {
          // 探测第一条非 degenerate_blank 切片：避免 seg_0 占位片头遮蔽 seg_1 正片向量缺失，同时全黑占位视频不触发无限重跑
          const firstNonBlank = videoChunks.find(c => !isDegenerateBlankMeta(c.meta))
          if (firstNonBlank) {
            const probeFp = `${fingerprint}:c${firstNonBlank.chunk_index ?? 0}`
            if (vectorProbeErrored && !presentVectorKeys.has(probeFp)) {
              missingReasons.push('video_vector_probe_error')
            } else if (!presentVectorKeys.has(probeFp)) {
              missingReasons.push('missing_video_chunk_vectors')
            }
          }
        }
      }

      if (effectiveConfig.capabilities.videoVisualAnalysisEnabled) {
        const expectedParamsHash = computeVideoVisualParamsHash(
          effectiveConfig.effectiveParams.videoFrameQuotaMax,
          effectiveConfig.effectiveParams.videoSoftTokenBudget ?? 140,
          (effectiveConfig.effectiveParams.videoCutSensitivity as any) || 'medium'
        )
        const segList = Array.isArray(segments) ? segments : []
        const seg0 = segList.find(s => s?.segment_index === 0)
        const seg0Degraded =
          typeof seg0?.error_message === 'string' &&
          seg0.error_message.includes('analysis_degraded')
        let videoSegmentsIncomplete = Boolean(
          seg0 && (seg0Degraded || !isVideoSegmentReusable(seg0, expectedParamsHash))
        )

        // Wave 3a 单一事实源：校验 effectiveLimitSec = Math.min(entitlementLimit, configuredLimit)
        // 窗口内 seg_1..N 的 pending / 未完备切片，窗口外超限尾巴直接跳过以防免费版/配置上限死循环
        if (!videoSegmentsIncomplete && segList.length > 0) {
          const effectiveLimitSec = resolveEffectiveVideoLimitSec(effectiveConfig)
          for (const seg of segList) {
            if (!seg || seg.segment_index === 0) continue
            const startPts = typeof seg.start_pts_sec === 'number' ? seg.start_pts_sec : 0
            if (startPts >= effectiveLimitSec) continue
            const segDegraded =
              typeof seg.error_message === 'string' &&
              seg.error_message.includes('analysis_degraded')
            if (
              seg.status === 'pending' ||
              segDegraded ||
              !isVideoSegmentReusable(seg, expectedParamsHash)
            ) {
              videoSegmentsIncomplete = true
              break
            }
          }
        }

        if (videoSegmentsIncomplete) {
          missingReasons.push('incomplete_video_segments')
        }
      }
    }
  } else if (
    category === FileCategory.DOCUMENT ||
    category === FileCategory.OFFICE ||
    category === FileCategory.EBOOK ||
    category === FileCategory.TEXT ||
    category === FileCategory.CODE
  ) {
    const hasDocVec =
      presentVectorKeys.has(fingerprint) || presentVectorKeys.has(`${fingerprint}:tc0`)
    if (vectorProbeErrored && !hasDocVec) {
      missingReasons.push('file_vector_probe_error')
    } else if (!hasDocVec) {
      missingReasons.push('missing_file_vector')
    }
  } else {
    if (vectorProbeErrored && !presentVectorKeys.has(fingerprint)) {
      missingReasons.push('file_vector_probe_error')
    } else if (!presentVectorKeys.has(fingerprint)) {
      missingReasons.push('missing_file_vector')
    }
  }

  const hasContent = resolveFieldPresence(row, 'content', recheckedPresence, fingerprint)
  const hasOcr = resolveFieldPresence(row, 'ocr', recheckedPresence, fingerprint)
  const hasLrc = resolveFieldPresence(row, 'lrc', recheckedPresence, fingerprint)
  const hasAsr = resolveFieldPresence(row, 'asr', recheckedPresence, fingerprint)

  let hasContentRatingInExif = false
  const exifRaw = safeDecompress(row?.exif)
  if (exifRaw) {
    try {
      const exifParsed = JSON.parse(exifRaw)
      if (
        exifParsed &&
        typeof exifParsed.content_rating === 'string' &&
        exifParsed.content_rating
      ) {
        hasContentRatingInExif = true
      }
    } catch (exifErr) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[StageReusePlanner] 解析 exif JSON 失败: fp=${fingerprint}`,
        exifErr
      )
    }
  }

  const sameFingerprint = attemptedEmpty?.fileFingerprint === fingerprint
  const effectiveOcrValid =
    sameFingerprint &&
    ocrRank(effectiveConfig.effectiveParams.ocrModelSize) <= ocrRank(attemptedEmpty?.ocrModelSize)
  const targetAsrSec =
    category === FileCategory.VIDEO
      ? effectiveConfig.effectiveParams.videoAsrDurationSec
      : effectiveConfig.effectiveParams.audioAnalysisDurationSec
  const effectiveAsrValid =
    sameFingerprint && targetAsrSec <= (attemptedEmpty?.asrDurationSec ?? -1)

  if (
    category === FileCategory.DOCUMENT ||
    category === FileCategory.OFFICE ||
    category === FileCategory.EBOOK ||
    category === FileCategory.TEXT ||
    category === FileCategory.CODE
  ) {
    if (!hasContent) {
      missingReasons.push('missing_document_content')
    }
    const ext = path.extname(filePath).toLowerCase()
    if (effectiveConfig.effectiveParams.enableOfficeCover && OFFICE_COVER_EXTS.has(ext)) {
      if (!row?.thumbnail_path) {
        missingReasons.push('missing_office_cover')
      }
    }
  } else if (category === FileCategory.IMAGE) {
    if (!row?.thumbnail_path) {
      missingReasons.push('missing_thumbnail')
    }
    if (
      effectiveConfig.effectiveParams.enableImageOcr &&
      !hasOcr &&
      !hasContent &&
      !(effectiveOcrValid && attemptedEmpty?.ocrEmpty)
    ) {
      missingReasons.push('missing_image_ocr')
    }
  } else if (category === FileCategory.AUDIO || category === FileCategory.VIDEO) {
    if (
      effectiveConfig.capabilities.asrEffectivelyEnabled &&
      targetAsrSec > 0 &&
      !hasLrc &&
      !hasAsr &&
      !hasContent &&
      !(effectiveAsrValid && attemptedEmpty?.asrEmpty) &&
      !audioCorruptBroken
    ) {
      missingReasons.push('missing_audio_transcript')
    }
  }

  // 与 workspace-recovery-queue-service 同源对齐：
  // 1) 3D/CAD/BIM/游戏动效/矢量设计格式缺失缩略图时记入 missing_thumbnail（仅限前端可渲染补图清单）；
  // 2) 全部视觉设计/3D/CAD/RAW 资产已有缩略图但视觉分析未闭环时，按三态（visualTagsApplied / attempted_empty.visualEmpty + visualEmptyFp）判定是否需补视觉分析。
  if (
    isRendererThumbnailCapable(filePath) &&
    !row?.thumbnail_path &&
    !missingReasons.includes('missing_thumbnail') &&
    !missingReasons.includes('missing_office_cover')
  ) {
    missingReasons.push('missing_thumbnail')
  } else if (
    isThumbnailVisualAnalysisCapable(filePath) &&
    row?.thumbnail_path &&
    applied?.visualTagsApplied !== true
  ) {
    const currentVisualFp = computeVisualCapabilityFingerprint(effectiveConfig)
    const isSameFileFp =
      !attemptedEmpty?.fileFingerprint ||
      !row?.file_fingerprint ||
      attemptedEmpty.fileFingerprint === row.file_fingerprint
    const isVisualEmptyValid =
      isSameFileFp &&
      attemptedEmpty?.visualEmpty === true &&
      typeof attemptedEmpty?.visualEmptyFp === 'string' &&
      attemptedEmpty.visualEmptyFp === currentVisualFp
    if (!isVisualEmptyValid && !missingReasons.includes('missing_visual_analysis')) {
      missingReasons.push('missing_visual_analysis')
    }
  }

  for (const r of hasVisualOrNsfwCapabilitySatisfied(
    category,
    applied,
    effectiveConfig,
    hasVisualOrFusedTagRel,
    hasContentRatingInExif,
    videoCorruptBroken
  )) {
    if (!missingReasons.includes(r)) missingReasons.push(r)
  }

  return missingReasons
}
