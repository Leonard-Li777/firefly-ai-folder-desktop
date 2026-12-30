import {
  isRendererThumbnailCapable,
  isThumbnailVisualAnalysisCapable
} from '../filesystem/renderer-thumbnail-extensions'
import {
  LogCategory,
  logger,
  getFileCategory,
  FileCategory,
  extractAnalysisElapsedMs
} from '@firefly/shared'
import { clearCorruptInputAttemptedEmptyOnDb, databaseService } from '../database/database-service'
import { userTierService } from '../user-tier/user-tier-service'
import {
  computeCapabilityFingerprintFromResolved,
  computeVisualCapabilityFingerprint,
  resolveWorkspaceEffectiveConfig,
  type EffectiveWorkspaceAIConfigResult
} from './workspace-analysis-context'
import {
  checkBasicDataCompleteness,
  resolveWorkspaceVideoDurationLimits
} from '../analysis-queue-service/file-processor/db-analysis-state'
import {
  CORRUPT_MEDIA_ANALYZER_VERSION,
  isCorruptMediaBreakerActive
} from '../analysis-queue-service/file-processor/stage-reuse-planner'
import { clearCorruptMediaMarkedCache } from '../analysis-queue-service/file-processor/stage-error-handler'

/**
 * 待补全文件恢复服务 (Recovery Queue Service)
 *
 * 业务背景：
 * 环境受限（缺模型/缺排版组件/降级档位）期间被跳过的分析阶段，在环境恢复后
 * 需要「可发现、可补全、可清除」的闭环。本服务为主进程唯一事实源，提供：
 *   1. 两类待补计数（横幅展示）：非视频缺口(OCR/封面/缩略图/内容) + 待续跑长视频切片
 *   2. 设置页待补文件清单（含每个文件的具体待补项 missingReasons）
 *   3. 永久清除（写 workspace_files.meta，清除后不再计数、不再被「立即补全」捞回）
 *   4. 横幅 24h 静默（写 virtual_directories.meta，关闭后 24 小时内即使有新文件也不再弹）
 *
 * 筛选口径（Story: 移除并重新添加同一目录后待补列表原样重现）：
 * - 待补项必须是「已进入过分析、持有文件指纹、基础数据仍不完整」的文件；
 * - 首次扫描入库、尚未首次分析（`file_fingerprint` 为空）的文件只是「待分析」，
 *   归分析队列负责，严禁计入待补清单与横幅计数，否则重新添加目录会立刻复现整张旧列表。
 *
 * 落库纪律（轻量复用弹性元数据列）：
 * - 清除标记存 workspace_files.meta（弹性 JSON，行级），横幅静默时间戳存
 *   virtual_directories.meta，直接复用既有列，本需求不涉及表结构变更（后续若需变更 Schema 须遵循 ADR-0090 平滑迁移）。
 * - 严禁写入 app_config（该表为云端 SSOT，会被 syncFromCloud 下行覆盖）。
 *
 * 性能取舍：
 * - 横幅计数走轻量 SQL（每次快照都要算，须快），为保守近似。
 * - 设置页清单逐文件走 checkBasicDataCompleteness 精确判定（用户主动打开，可接受较慢），
 *   含向量探活等重 IO，二者数量可能略有出入，以清单为权威。
 */

/** 横幅关闭静默时长：24 小时。关闭后 24h 内即使有新文件进入待补也不再弹。 */
export const RECOVERY_BANNER_SILENCE_MS = 24 * 60 * 60 * 1000

/** 单个待补文件（设置页清单项） */
export interface RecoverableFileItem {
  /** workspace_files.id（行级稳定标识） */
  workspaceFileId: number
  fileFingerprint: string | null
  path: string
  name: string
  /** AI / 用户智能文件名（来自 files.smart_name） */
  smartName?: string | null
  /** 已记录的总分析耗时（毫秒，来自 file_contents.analysis_stats） */
  totalElapsedMs?: number | null
  fileSize: number
  /** 具体待补项缺口码（missingReasons）；pending_video 表示待续跑长视频切片 */
  missingReasons: string[]
  /** 是否为待续跑长视频 */
  isPendingVideo: boolean
}

/** 设置页待补清单整体结构 */
export interface RecoveryQueueResult {
  success: boolean
  items: RecoverableFileItem[]
  error?: string
}

/** 将缺口码映射为用户能理解的大白话类别（用于横幅文案与设置页徽章） */
export function classifyMissingReason(
  reason: string
): 'ocr' | 'cover' | 'thumbnail' | 'content' | 'vector' | 'asr' | 'video' | 'other' {
  if (
    reason === 'pending_video' ||
    reason.startsWith('missing_video_chunks') ||
    reason.startsWith('video_chunk_span_outdated') ||
    reason.startsWith('missing_video_chunk_vectors') ||
    reason === 'video_vector_probe_error' ||
    reason === 'incomplete_video_segments'
  ) {
    return 'video'
  }
  if (reason === 'missing_image_ocr') return 'ocr'
  if (reason === 'missing_office_cover') return 'cover'
  if (reason === 'missing_thumbnail') return 'thumbnail'
  if (reason === 'missing_document_content') return 'content'
  if (reason === 'missing_file_vector' || reason === 'file_vector_probe_error') return 'vector'
  if (reason === 'missing_audio_transcript') return 'asr'
  return 'other'
}

const OFFICE_COVER_EXTENSIONS = new Set([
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

/** 轻量扫描单行（SQL 侧用 octet_length 做 O(1) 布尔投影，避免拉取全文/OCR/ASR 大列阻塞主进程） */
interface ScanRow {
  id: number
  file_fingerprint: string | null
  path: string
  name: string
  file_size: number
  thumbnail_path: string | null
  meta: string | null
  has_content: number
  has_ocr: number
  has_lrc: number
  has_asr: number
  analysis_stats: string | null
}

/** 读取文件的 attempted_empty 空尝试履历（前置子串短路避免对不含该字段的行做无效 JSON.parse） */
function readAttemptedEmpty(
  statsRaw: string | null,
  fingerprint: string | null
): {
  ocrEmpty?: boolean
  asrEmpty?: boolean
  visualEmpty?: boolean
  visualEmptyFp?: string
  ocrModelSize?: 'tiny' | 'small'
  asrDurationSec?: number
  fileFingerprint?: string
  corruptVideoFp?: string
  corruptVideoCode?: string
  corruptVideoVer?: string
  corruptAudioFp?: string
  corruptAudioCode?: string
  corruptAudioVer?: string
} {
  if (!statsRaw || !statsRaw.includes('attempted_empty')) return {}
  try {
    const stats = JSON.parse(statsRaw)
    if (stats && typeof stats.attempted_empty === 'object' && stats.attempted_empty) {
      return stats.attempted_empty
    }
  } catch (err) {
    // 解析失败视为无履历，显式告警并保守重报（禁止静默吞错）
    logger.warn(
      LogCategory.FILE_ANALYSIS,
      `[RecoveryQueue] 解析 analysis_stats 脏 JSON 失败，保守按无空尝试履历处理 (fingerprint=${fingerprint ?? 'null'}):`,
      err
    )
  }
  return {}
}

/** 读取 analysis_stats.appliedCapabilities.visualTagsApplied 标记 */
function hasVisualTagsApplied(statsRaw: string | null): boolean {
  if (!statsRaw || !statsRaw.includes('visualTagsApplied')) return false
  try {
    const stats = JSON.parse(statsRaw)
    return (
      stats?.appliedCapabilities?.visualTagsApplied === true ||
      stats?.applied_capabilities?.visualTagsApplied === true ||
      stats?.visualTagsApplied === true
    )
  } catch {
    return false
  }
}

/**
 * 是否具备「可补全」的分析痕迹：只有已经拿到文件指纹（即至少进入过一次分析阶段）的文件，
 * 才可能产生「分析阶段被环境能力缺口跳过」的待补项。
 *
 * 首次扫描入库、尚未开始首次分析的文件 `file_fingerprint` 为空，其内容/缩略图/转录天然全缺，
 * 若参与判定会被 `checkBasicDataCompleteness` 判为 `no_fingerprint` 而全部塞进待补清单——
 * 表现为「移除并重新添加同一目录后，旧待补列表原样重现」，实为新入库文件被误判。
 * 因此本服务统一以「有指纹」作为待补前提；无指纹文件归分析队列负责，与待补语义无关。
 */
function hasAnalysisFootprint(
  fileFingerprint: string | null | undefined
): fileFingerprint is string {
  return typeof fileFingerprint === 'string' && fileFingerprint.length > 0
}

/** 判断某文件当前是否被标记为「已清除」（兼容历史 recovery_cleared 与独立 env_recovery_cleared；前置子串短路） */
function isCleared(metaRaw: string | null, workspaceFileId?: number): boolean {
  if (
    !metaRaw ||
    (!metaRaw.includes('recovery_cleared') && !metaRaw.includes('env_recovery_cleared'))
  ) {
    return false
  }
  try {
    const meta = JSON.parse(metaRaw)
    return (
      meta?.recovery_cleared === true ||
      meta?.recovery_cleared === 1 ||
      meta?.env_recovery_cleared === true ||
      meta?.env_recovery_cleared === 1
    )
  } catch (err) {
    logger.warn(
      LogCategory.FILE_ANALYSIS,
      `[RecoveryQueue] 解析 workspace_files.meta 脏 JSON 失败，保守视为未清除 (workspaceFileId=${workspaceFileId ?? 'unknown'}):`,
      err
    )
    return false
  }
}

/** 轻量扫描能力门控选项（与 StageReusePlanner.evaluateRowCompleteness 同源对齐） */
export interface LightScanCapabilityOptions {
  /** 是否启用图片 OCR（未传时默认 true，保持单测向后兼容） */
  enableImageOcr?: boolean
  /** 是否启用 Office 首页封面（未传时默认 true，保持单测向后兼容） */
  enableOfficeCover?: boolean
  /** 是否有效启用语音转文字（未传时默认 true，保持单测向后兼容） */
  asrEffectivelyEnabled?: boolean
  /** 音频目标转写时长（秒，<= 0 时不计缺口） */
  audioAnalysisDurationSec?: number
  /** 视频目标转写时长（秒，<= 0 时不计缺口） */
  videoAsrDurationSec?: number
  /** 是否启用视频画面深度分析（未传时默认 true，保持单测向后兼容） */
  videoVisualAnalysisEnabled?: boolean
  /** 有效视频分析时长上限（秒）；传入有限值时仅统计 start_pts_sec < effectiveVideoLimitSec 的切片 */
  effectiveVideoLimitSec?: number
  /** 当前工作区视觉能力指纹（用于渲染补图后 visualEmptyFp 失效比对，未传时兼容旧单测） */
  visualCapabilityFingerprint?: string
  /** 当前损坏媒体 422 熔断逻辑版本（缺省取 CORRUPT_MEDIA_ANALYZER_VERSION，供升级自愈测试注入） */
  corruptMediaAnalyzerVer?: string
}

/** 从工作区生效配置抽取轻量扫描门控参数（缺省字段保持 undefined，交由调用侧兜底） */
export function buildLightScanOptionsFromEffectiveConfig(
  effectiveConfig: EffectiveWorkspaceAIConfigResult,
  computedLimits?: unknown
): LightScanCapabilityOptions {
  const params = effectiveConfig?.effectiveParams
  const caps = effectiveConfig?.capabilities
  const hasVideoLimit =
    typeof params?.videoAnalyzeDurationSec === 'number' ||
    typeof caps?.videoMaxAnalyzeSec === 'number'
  const effectiveVideoLimitSec = hasVideoLimit
    ? resolveWorkspaceVideoDurationLimits(effectiveConfig, computedLimits as any).effectiveLimitSec
    : undefined

  return {
    enableImageOcr: typeof params?.enableImageOcr === 'boolean' ? params.enableImageOcr : undefined,
    enableOfficeCover:
      typeof params?.enableOfficeCover === 'boolean' ? params.enableOfficeCover : undefined,
    asrEffectivelyEnabled:
      typeof caps?.asrEffectivelyEnabled === 'boolean' ? caps.asrEffectivelyEnabled : undefined,
    audioAnalysisDurationSec:
      typeof params?.audioAnalysisDurationSec === 'number'
        ? params.audioAnalysisDurationSec
        : undefined,
    videoAsrDurationSec:
      typeof params?.videoAsrDurationSec === 'number' ? params.videoAsrDurationSec : undefined,
    videoVisualAnalysisEnabled:
      typeof caps?.videoVisualAnalysisEnabled === 'boolean'
        ? caps.videoVisualAnalysisEnabled
        : undefined,
    effectiveVideoLimitSec,
    visualCapabilityFingerprint: computeVisualCapabilityFingerprint(effectiveConfig)
  }
}

/** 轻量扫描：横幅计数用，纯 DB 判定、跳过向量探活，按工作区能力开关与文件分类精准门控 */
export function scanRecoverableFilesLight(
  db: any,
  workspaceId: number,
  options?: LightScanCapabilityOptions
): RecoverableFileItem[] {
  const rows = db
    .prepare(
      `SELECT wf.id, wf.file_fingerprint, wf.path, wf.name, wf.file_size, wf.thumbnail_path, wf.meta,
              CASE WHEN fc.content IS NOT NULL AND octet_length(fc.content) > 0 THEN 1 ELSE 0 END AS has_content,
              CASE WHEN fc.ocr IS NOT NULL AND octet_length(fc.ocr) > 0 THEN 1 ELSE 0 END AS has_ocr,
              CASE WHEN fc.lrc IS NOT NULL AND octet_length(fc.lrc) > 0 THEN 1 ELSE 0 END AS has_lrc,
              CASE WHEN fc.asr IS NOT NULL AND octet_length(fc.asr) > 0 THEN 1 ELSE 0 END AS has_asr,
              fc.analysis_stats
       FROM workspace_files wf
       LEFT JOIN file_contents fc ON wf.file_fingerprint = fc.file_fingerprint
       WHERE wf.workspace_id = ?
         AND wf.file_fingerprint IS NOT NULL
         AND length(wf.file_fingerprint) > 0`
    )
    .all(workspaceId) as ScanRow[]

  // 一次查出该工作区所有待续跑长视频切片的 file_fingerprint 集合（限定 k >= 1 且 seg_0 已完成，Spec §2.2）
  // 注意：严禁在 SQL 中对 wf.meta 调用 json_extract（脏 JSON 会令整条副查询抛 malformed JSON），
  // recovery_cleared 过滤统一交由下方循环的 JS isCleared(row.meta)（带 try/catch 容错）执行。
  const videoVisualEnabled = options?.videoVisualAnalysisEnabled ?? true
  const hasEffectiveVideoLimit =
    typeof options?.effectiveVideoLimitSec === 'number' &&
    Number.isFinite(options.effectiveVideoLimitSec)
  const pendingVideoIds = new Set<string>(
    !videoVisualEnabled || (hasEffectiveVideoLimit && (options?.effectiveVideoLimitSec ?? 0) <= 0)
      ? []
      : (
          (hasEffectiveVideoLimit
            ? db
                .prepare(
                  `SELECT DISTINCT fvs.file_fingerprint
                   FROM file_video_segments fvs
                   INNER JOIN workspace_files wf ON wf.file_fingerprint = fvs.file_fingerprint
                   WHERE wf.workspace_id = ?
                     AND fvs.segment_index >= 1
                     AND fvs.status = 'pending'
                     AND fvs.start_pts_sec < ?
                     AND EXISTS (
                       SELECT 1 FROM file_video_segments s0
                       WHERE s0.file_fingerprint = fvs.file_fingerprint AND s0.segment_index = 0 AND s0.status = 'completed'
                     )`
                )
                .all(workspaceId, options!.effectiveVideoLimitSec)
            : db
                .prepare(
                  `SELECT DISTINCT fvs.file_fingerprint
                   FROM file_video_segments fvs
                   INNER JOIN workspace_files wf ON wf.file_fingerprint = fvs.file_fingerprint
                   WHERE wf.workspace_id = ?
                     AND fvs.segment_index >= 1
                     AND fvs.status = 'pending'
                     AND EXISTS (
                       SELECT 1 FROM file_video_segments s0
                       WHERE s0.file_fingerprint = fvs.file_fingerprint AND s0.segment_index = 0 AND s0.status = 'completed'
                     )`
                )
                .all(workspaceId)) as Array<{ file_fingerprint: string }>
        ).map(r => r.file_fingerprint)
  )

  const enableImageOcr = options?.enableImageOcr ?? true
  const enableOfficeCover = options?.enableOfficeCover ?? true
  const asrEffectivelyEnabled = options?.asrEffectivelyEnabled ?? true
  const currentAnalyzerVer = options?.corruptMediaAnalyzerVer ?? CORRUPT_MEDIA_ANALYZER_VERSION

  const items: RecoverableFileItem[] = []
  for (const row of rows) {
    // 尚未首次分析（无指纹）的新入库文件不属待补，见 hasAnalysisFootprint 注释
    const fingerprint = row.file_fingerprint
    if (!hasAnalysisFootprint(fingerprint)) continue
    if (isCleared(row.meta, row.id)) continue

    const missingReasons: string[] = []
    const category = getFileCategory(row.path)
    const attempted = readAttemptedEmpty(row.analysis_stats, row.file_fingerprint)
    const videoCorruptBroken = isCorruptMediaBreakerActive(
      attempted,
      fingerprint,
      'video',
      currentAnalyzerVer
    )
    const audioCorruptBroken = isCorruptMediaBreakerActive(
      attempted,
      fingerprint,
      'audio',
      currentAnalyzerVer
    )
    const isPendingVideo = pendingVideoIds.has(fingerprint) && !videoCorruptBroken
    if (isPendingVideo) {
      missingReasons.push('pending_video')
    }

    const hasContent = Boolean(row.has_content)
    const hasOcr = Boolean(row.has_ocr)
    const hasLrc = Boolean(row.has_lrc)
    const hasAsr = Boolean(row.has_asr)

    if (category === FileCategory.IMAGE) {
      if (!row.thumbnail_path) missingReasons.push('missing_thumbnail')
      if (enableImageOcr && !hasOcr && !hasContent) {
        if (attempted.ocrEmpty !== true) missingReasons.push('missing_image_ocr')
      }
    } else if (category === FileCategory.AUDIO || category === FileCategory.VIDEO) {
      const targetAsrSec =
        category === FileCategory.VIDEO
          ? (options?.videoAsrDurationSec ?? 1)
          : (options?.audioAnalysisDurationSec ?? 1)
      if (
        asrEffectivelyEnabled &&
        targetAsrSec > 0 &&
        !hasLrc &&
        !hasAsr &&
        !hasContent &&
        !audioCorruptBroken
      ) {
        if (attempted.asrEmpty !== true) missingReasons.push('missing_audio_transcript')
      }
    } else if (
      category === FileCategory.DOCUMENT ||
      category === FileCategory.OFFICE ||
      category === FileCategory.EBOOK ||
      category === FileCategory.TEXT ||
      category === FileCategory.CODE
    ) {
      // 仅文档 / Office / 电子书 / 文本 / 代码检查正文内容（严格对齐 StageReusePlanner.evaluateRowCompleteness，
      // 严禁落入无条件 else 将 .lnk / .exe / 压缩包等 OTHER 分类误判为缺正文）
      if (!hasContent) missingReasons.push('missing_document_content')
      // Office 封面（按扩展名与有效配置门控判定，未安装 LibreOffice / 关闭封面时不计缺口）
      const ext = row.path.slice(row.path.lastIndexOf('.')).toLowerCase()
      if (enableOfficeCover && OFFICE_COVER_EXTENSIONS.has(ext) && !row.thumbnail_path) {
        missingReasons.push('missing_office_cover')
      }
    }

    // 3D / CAD / BIM / 游戏动效 / 平面UI / RAW 等视觉设计资产：
    // 1) 属前端可渲染补图清单且尚无缩略图 → 纳入待补队列「缩略图」缺口；
    // 2) 属视觉设计资产（含 Omni 提图的 .fig/.sketch/.xd/.af* 及全部 RAW/3D/动效）且已有缩略图 → 按三态判定是否需回流补视觉分析。
    if (
      isRendererThumbnailCapable(row.path) &&
      !row.thumbnail_path &&
      !missingReasons.includes('missing_thumbnail') &&
      !missingReasons.includes('missing_office_cover')
    ) {
      missingReasons.push('missing_thumbnail')
    } else if (
      isThumbnailVisualAnalysisCapable(row.path) &&
      row.thumbnail_path &&
      !hasVisualTagsApplied(row.analysis_stats)
    ) {
      const currentVisualFp = options?.visualCapabilityFingerprint
      const isVisualEmptyValid =
        attempted.visualEmpty === true &&
        (!currentVisualFp ||
          (typeof attempted.visualEmptyFp === 'string' &&
            attempted.visualEmptyFp === currentVisualFp))
      if (!isVisualEmptyValid) {
        missingReasons.push('missing_visual_analysis')
      }
    }

    if (missingReasons.length > 0) {
      items.push({
        workspaceFileId: row.id,
        fileFingerprint: row.file_fingerprint,
        path: row.path,
        name: row.name,
        fileSize: Number(row.file_size ?? 0),
        missingReasons,
        isPendingVideo
      })
    }
  }
  return items
}

/** 两类横幅计数（非视频缺口数 + 待续跑长视频数） */
export interface RecoveryCounts {
  nonVideoCount: number
  pendingVideoCount: number
  totalCount: number
}

export function countRecoverableByCategory(
  db: any,
  workspaceId: number,
  options?: { isFreeTier?: boolean } & LightScanCapabilityOptions
): RecoveryCounts {
  const items = scanRecoverableFilesLight(db, workspaceId, options)
  let nonVideo = 0
  let pendingVideo = 0
  for (const it of items) {
    if (it.isPendingVideo) pendingVideo += 1
    else nonVideo += 1
  }
  if (options?.isFreeTier) {
    pendingVideo = 0
  }
  return {
    nonVideoCount: nonVideo,
    pendingVideoCount: pendingVideo,
    totalCount: nonVideo + pendingVideo
  }
}

/**
 * 精确扫描（设置页清单用）：逐文件调用 checkBasicDataCompleteness，含向量探活与能力开关判定。
 * 性能：含 Omni zvec 探活等重 IO，仅在用户主动打开设置页时调用，不用于每次快照的横幅计数。
 * 返回已过滤掉 cleared 文件的清单（清除的文件不再列出，符合「清除后不再补全」）。
 */
export async function listRecoverableFilesPrecise(
  workspaceId: number
): Promise<RecoveryQueueResult> {
  const db = databaseService.db
  if (!db || !Number.isFinite(workspaceId)) {
    return { success: false, items: [], error: 'INVALID_WORKSPACE_OR_DB' }
  }
  try {
    const effectiveConfig = await resolveWorkspaceEffectiveConfig(workspaceId)
    const { effectiveLimitSec } = resolveWorkspaceVideoDurationLimits(
      effectiveConfig,
      userTierService.getCachedData?.()?.computed_limits
    )
    const rows = db
      .prepare(
        `SELECT wf.id, wf.file_fingerprint, wf.path, wf.name, wf.file_size, wf.meta,
                f.smart_name AS smart_name,
                fc.analysis_stats AS analysis_stats
         FROM workspace_files wf
         LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
         LEFT JOIN file_contents fc ON wf.file_fingerprint = fc.file_fingerprint
         WHERE wf.workspace_id = ?`
      )
      .all(workspaceId) as Array<{
      id: number
      file_fingerprint: string | null
      path: string
      name: string
      file_size: number
      meta: string
      smart_name: string | null
      analysis_stats: string | null
    }>

    const items: RecoverableFileItem[] = []
    for (const row of rows) {
      // 尚未首次分析（无指纹）的新入库文件不属待补，见 hasAnalysisFootprint 注释
      if (!hasAnalysisFootprint(row.file_fingerprint)) continue
      if (isCleared(row.meta, row.id)) continue
      const missingReasons: string[] = []

      // 待续跑长视频（严格限定视觉引擎启用、k >= 1、在有效上限内且 seg_0 已完成，Spec §2.2）
      if (row.file_fingerprint != null && effectiveConfig.capabilities.videoVisualAnalysisEnabled) {
        const pendingSeg = db
          .prepare(
            `SELECT 1 FROM file_video_segments s
             WHERE s.file_fingerprint = ?
               AND s.segment_index >= 1
               AND s.status = 'pending'
               AND s.start_pts_sec < ?
               AND EXISTS (
                 SELECT 1 FROM file_video_segments s0
                 WHERE s0.file_fingerprint = s.file_fingerprint AND s0.segment_index = 0 AND s0.status = 'completed'
               )
             LIMIT 1`
          )
          .get(row.file_fingerprint, effectiveLimitSec)
        if (pendingSeg) missingReasons.push('pending_video')
      }

      // 复用权威完整性判定（含向量探活、attempted_empty 短路、能力开关）
      const completeness = await checkBasicDataCompleteness(
        db,
        workspaceId,
        row.path,
        effectiveConfig,
        row.file_fingerprint ?? undefined
      )
      if (!completeness.isComplete) {
        for (const r of completeness.missingReasons) {
          if (!missingReasons.includes(r)) missingReasons.push(r)
        }
      }

      if (missingReasons.length > 0) {
        items.push({
          workspaceFileId: row.id,
          fileFingerprint: row.file_fingerprint,
          path: row.path,
          name: row.name,
          smartName:
            typeof row.smart_name === 'string' && row.smart_name.trim()
              ? row.smart_name.trim()
              : null,
          totalElapsedMs: extractAnalysisElapsedMs(row.analysis_stats),
          fileSize: Number(row.file_size ?? 0),
          missingReasons,
          isPendingVideo: missingReasons.includes('pending_video')
        })
      }
    }
    return { success: true, items }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 精确清单扫描失败:', error)
    return { success: false, items: [], error: message }
  }
}

/** 永久清除：写 workspace_files.meta.recovery_cleared，清除后不再计数、不再被「立即补全」捞回 */
export function clearRecoverableFiles(
  workspaceId: number,
  workspaceFileIds?: number[]
): { success: boolean; cleared?: number; error?: string } {
  const db = databaseService.db
  if (!db || !Number.isFinite(workspaceId)) {
    return { success: false, error: 'INVALID_WORKSPACE_OR_DB' }
  }
  const targetIds: number[] =
    Array.isArray(workspaceFileIds) && workspaceFileIds.length > 0
      ? workspaceFileIds
      : scanRecoverableFilesLight(db, workspaceId).map(it => it.workspaceFileId)

  if (targetIds.length === 0) {
    return { success: true, cleared: 0 }
  }
  try {
    const getIdStmt = db.prepare(
      `SELECT id, meta FROM workspace_files WHERE id = ? AND workspace_id = ?`
    )
    const updStmt = db.prepare(`UPDATE workspace_files SET meta = ? WHERE id = ?`)
    let cleared = 0
    const tx = db.transaction((ids: number[]) => {
      for (const id of ids) {
        const row = getIdStmt.get(id, workspaceId) as { id: number; meta: string } | undefined
        if (!row) continue
        let meta: Record<string, unknown> = {}
        try {
          meta = row.meta ? JSON.parse(row.meta) : {}
        } catch {
          meta = {}
        }
        meta.recovery_cleared = true
        meta.recovery_cleared_at = new Date().toISOString()
        updStmt.run(JSON.stringify(meta), row.id)
        cleared += 1
      }
    })
    tx(targetIds)

    if (cleared > 0) {
      try {
        const { workspaceRuntimeContextService } = require('./workspace-runtime-context-service')
        workspaceRuntimeContextService.notifyChanged('recovery_cleared')
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 广播运行时上下文变更失败:', err)
      }

      try {
        const { analysisQueueService } = require('../analysis-queue-service')
        void analysisQueueService.notifyWorkspaceConfigChangedForBackfill(workspaceId)
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 刷新后台视频回填器计数失败:', err)
      }
    }

    return { success: true, cleared }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 清除待补文件失败:', error)
    return { success: false, error: message }
  }
}

export type EnvRecoverySkipFilter = 'all' | 'ocr' | 'content' | 'asr' | 'other'

function matchesEnvRecoveryFilter(
  missingReasons: string[],
  filter: EnvRecoverySkipFilter
): boolean {
  const nonVideoReasons = missingReasons.filter(r => classifyMissingReason(r) !== 'video')
  if (nonVideoReasons.length === 0) return false
  if (filter === 'all') return true
  return nonVideoReasons.some(reason => {
    const category = classifyMissingReason(reason)
    if (filter === 'ocr') return category === 'ocr'
    if (filter === 'content') return category === 'content'
    if (filter === 'asr') return category === 'asr'
    return (
      category === 'cover' ||
      category === 'thumbnail' ||
      category === 'vector' ||
      category === 'other'
    )
  })
}

/**
 * 仅跳过指定工作区能力恢复队列中的匹配项：写独立键 meta.env_recovery_cleared，
 * 绝不影响长视频待补页签，并广播 recovery_cleared 刷新运行时上下文。
 */
export async function skipRecoverableFiles(
  workspaceId: number,
  filter: EnvRecoverySkipFilter = 'all'
): Promise<{ success: boolean; cleared?: number; error?: string }> {
  const db = databaseService.db
  if (!db || !Number.isFinite(workspaceId)) {
    return { success: false, error: 'INVALID_WORKSPACE_OR_DB' }
  }
  const precise = await listRecoverableFilesPrecise(workspaceId)
  if (!precise.success) {
    return { success: false, error: precise.error }
  }
  const targetIds = precise.items
    .filter(item => matchesEnvRecoveryFilter(item.missingReasons, filter))
    .map(item => item.workspaceFileId)

  if (targetIds.length === 0) {
    return { success: true, cleared: 0 }
  }
  try {
    const getIdStmt = db.prepare(
      `SELECT id, meta FROM workspace_files WHERE id = ? AND workspace_id = ?`
    )
    const updStmt = db.prepare(`UPDATE workspace_files SET meta = ? WHERE id = ?`)
    const nowIso = new Date().toISOString()
    let cleared = 0
    const tx = db.transaction((ids: number[]) => {
      for (const id of ids) {
        const row = getIdStmt.get(id, workspaceId) as { id: number; meta: string } | undefined
        if (!row) continue
        let meta: Record<string, unknown> = {}
        try {
          meta = row.meta ? JSON.parse(row.meta) : {}
        } catch {
          meta = {}
        }
        meta.env_recovery_cleared = true
        meta.env_recovery_cleared_at = nowIso
        updStmt.run(JSON.stringify(meta), row.id)
        cleared += 1
      }
    })
    tx(targetIds)

    if (cleared > 0) {
      try {
        const { workspaceRuntimeContextService } = require('./workspace-runtime-context-service')
        workspaceRuntimeContextService.notifyChanged('recovery_cleared')
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 广播运行时上下文变更失败:', err)
      }
    }
    return { success: true, cleared }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 按过滤维度跳过能力恢复项失败:', error)
    return { success: false, error: message }
  }
}

/** 手动重投/重试能力恢复项时，双清 recovery_cleared 与 env_recovery_cleared */
function clearEnvRecoveryClearedMetaForIds(
  db: any,
  workspaceId: number,
  workspaceFileIds: number[]
): void {
  if (workspaceFileIds.length === 0) return
  const getStmt = db.prepare(
    `SELECT id, meta FROM workspace_files WHERE id = ? AND workspace_id = ?`
  )
  const updStmt = db.prepare(`UPDATE workspace_files SET meta = ? WHERE id = ?`)
  const tx = db.transaction((ids: number[]) => {
    for (const id of ids) {
      const row = getStmt.get(id, workspaceId) as { id: number; meta: string | null } | undefined
      if (
        !row?.meta ||
        (!row.meta.includes('recovery_cleared') && !row.meta.includes('env_recovery_cleared'))
      ) {
        continue
      }
      try {
        const meta = JSON.parse(row.meta) as Record<string, unknown>
        if (
          meta.recovery_cleared ||
          meta.env_recovery_cleared ||
          meta.recovery_cleared_at ||
          meta.env_recovery_cleared_at
        ) {
          delete meta.recovery_cleared
          delete meta.recovery_cleared_at
          delete meta.env_recovery_cleared
          delete meta.env_recovery_cleared_at
          updStmt.run(JSON.stringify(meta), row.id)
        }
      } catch {
        continue
      }
    }
  })
  tx(workspaceFileIds)
}

/** 读取横幅静默时间戳；null = 未静默或已过 24h */
function readBannerSilencedAt(db: any, workspaceId: number): number | null {
  const row = db.prepare(`SELECT meta FROM workspaces WHERE workspace_id = ?`).get(workspaceId) as
    | { meta: string }
    | undefined
  if (!row?.meta) return null
  try {
    const meta = JSON.parse(row.meta)
    const ts = meta?.recovery_banner_dismissed_at
    return typeof ts === 'number' ? ts : null
  } catch {
    return null
  }
}

/** 横幅是否处于 24h 静默期（关闭后 24h 内即使有新文件也不再弹） */
export function isRecoveryBannerSilenced(db: any, workspaceId: number): boolean {
  const silencedAt = readBannerSilencedAt(db, workspaceId)
  if (silencedAt == null) return false
  return Date.now() - silencedAt < RECOVERY_BANNER_SILENCE_MS
}

/** 记录横幅关闭：写 workspaces.meta.recovery_banner_dismissed_at = now，启动 24h 静默 */
export function dismissRecoveryBanner(workspaceId: number): { success: boolean; error?: string } {
  const db = databaseService.db
  if (!db || !Number.isFinite(workspaceId)) {
    return { success: false, error: 'INVALID_WORKSPACE_OR_DB' }
  }
  try {
    const row = db
      .prepare(`SELECT meta FROM workspaces WHERE workspace_id = ?`)
      .get(workspaceId) as { meta: string } | undefined
    let meta: Record<string, unknown> = {}
    try {
      meta = row?.meta ? JSON.parse(row.meta) : {}
    } catch {
      meta = {}
    }
    meta.recovery_banner_dismissed_at = Date.now()
    db.prepare(`UPDATE workspaces SET meta = ? WHERE workspace_id = ?`).run(
      JSON.stringify(meta),
      workspaceId
    )
    return { success: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 记录横幅关闭失败:', error)
    return { success: false, error: message }
  }
}

/**
 * 触发补全入队：把指定文件的「待续跑长视频」与非视频缺口一并交还分析队列。
 * - 复用既有 addItems（队列内部按需重新跑 checkBasicDataCompleteness 决定补哪些阶段）。
 * - 仅入队未被清除的文件；清除的文件即使传入也被忽略。
 */
export interface EnqueueRecoveryOptions {
  /** 触发来源：手动点击（默认，无批次上限且忽略冷却）或空闲级联自动触发 */
  source?: 'manual' | 'auto_idle'
  /** 自动触发时单批回流主队列的推理型文件上限 */
  batchLimit?: number
  /** 自动触发时的跳过回调（如冷却表拦截，传入工作区当前能力指纹用于懒失效判定） */
  shouldSkipItem?: (item: RecoverableFileItem, capabilityFingerprint?: string) => boolean
  /** 本批实际派发到主队列或 D1 的条目回调 */
  onAutoDispatched?: (items: RecoverableFileItem[], capabilityFingerprint?: string) => void
  /** 异步落盘/入队前二次核验资格（防 evalEpoch 漂移与 TOCTOU） */
  isStillEligible?: () => boolean
  /** 是否跳过长视频回填启动（由 IdleBackfillCoordinator 统一按 P2 -> P3 级联控制） */
  skipVideoBackfillStart?: boolean
}

export async function enqueueRecovery(
  workspaceId: number,
  workspaceFileIds?: number[],
  options?: EnqueueRecoveryOptions
): Promise<{
  success: boolean
  queued?: number
  rendererThumbQueued?: number
  nonVideoQueued?: number
  error?: string
}> {
  const db = databaseService.db
  if (!db || !Number.isFinite(workspaceId)) {
    return { success: false, error: 'INVALID_WORKSPACE_OR_DB' }
  }
  try {
    let scanOptions: LightScanCapabilityOptions | undefined
    let capabilityFingerprint: string | undefined
    try {
      const effectiveConfig = await resolveWorkspaceEffectiveConfig(workspaceId)
      scanOptions = buildLightScanOptionsFromEffectiveConfig(
        effectiveConfig,
        userTierService.getCachedData?.()?.computed_limits
      )
      capabilityFingerprint = computeCapabilityFingerprintFromResolved(effectiveConfig)
    } catch (cfgErr) {
      logger.warn(
        LogCategory.SYSTEM,
        `[RecoveryQueue] enqueueRecovery 解析工作区 ${workspaceId} 有效配置失败，回退默认轻量扫描口径:`,
        cfgErr
      )
    }
    if (options?.isStillEligible && !options.isStillEligible()) {
      return { success: true, queued: 0, rendererThumbQueued: 0, nonVideoQueued: 0 }
    }
    if (options?.source !== 'auto_idle' && workspaceFileIds && workspaceFileIds.length > 0) {
      clearEnvRecoveryClearedMetaForIds(db, workspaceId, workspaceFileIds)
      // 手动重投时同步幂等清除目标文件的 422 损坏媒体熔断键与进程内去重缓存
      const placeholders = workspaceFileIds.map(() => '?').join(',')
      const fpRows = db
        .prepare(
          `SELECT DISTINCT file_fingerprint FROM workspace_files
           WHERE workspace_id = ? AND id IN (${placeholders})
             AND file_fingerprint IS NOT NULL AND length(file_fingerprint) > 0`
        )
        .all(workspaceId, ...workspaceFileIds) as Array<{ file_fingerprint: string }>
      for (const r of fpRows) {
        clearCorruptInputAttemptedEmptyOnDb(db, r.file_fingerprint)
        clearCorruptMediaMarkedCache(r.file_fingerprint)
      }
    }
    let items = scanRecoverableFilesLight(db, workspaceId, scanOptions)
    if (workspaceFileIds && workspaceFileIds.length > 0) {
      const idSet = new Set(workspaceFileIds)
      items = items.filter(it => idSet.has(it.workspaceFileId))

      // 若传入的 ID 在轻量扫描中未完全命中（例如属于精确扫描发现的深层缺口），直查 workspace_files 补齐
      const foundIdSet = new Set(items.map(it => it.workspaceFileId))
      const missingIds = workspaceFileIds.filter(id => !foundIdSet.has(id))
      if (missingIds.length > 0) {
        const placeholders = missingIds.map(() => '?').join(',')
        const missingRows = db
          .prepare(
            `SELECT wf.id, wf.file_fingerprint, wf.path, wf.name, wf.file_size, wf.meta
             FROM workspace_files wf
             WHERE wf.workspace_id = ? AND wf.id IN (${placeholders})`
          )
          .all(workspaceId, ...missingIds) as Array<{
          id: number
          file_fingerprint: string | null
          path: string
          name: string
          file_size: number
          meta: string
        }>
        for (const row of missingRows) {
          // 无指纹的新入库文件不属待补，交由分析队列首跑，见 hasAnalysisFootprint 注释
          if (!hasAnalysisFootprint(row.file_fingerprint)) continue
          if (isCleared(row.meta, row.id)) continue
          items.push({
            workspaceFileId: row.id,
            fileFingerprint: row.file_fingerprint,
            path: row.path,
            name: row.name,
            fileSize: Number(row.file_size ?? 0),
            missingReasons: ['precise_recovery_item'],
            isPendingVideo: false
          })
        }
      }
    }
    if (items.length === 0) return { success: true, queued: 0 }
    const { analysisQueueService } = await import('../analysis-queue-service')
    // Spec §2.2 & §3.3：含非视频缺口（OCR/封面/转录）的文件入主队列重跑标签与 Stage 3/4；
    // 纯长视频待补切片禁止入主队列 addItems；免费版横幅/手动恢复不触发后台补齐空跑。
    const cachedTier = userTierService.getCachedData?.()
    const isFreeTier = !cachedTier || cachedTier.tier === 'free'

    // 支持前端渲染补图且缺少缩略图的文件：分流到低并发（concurrency=1）后台渲染补图服务
    let rendererThumbItems = items.filter(
      it => it.missingReasons.includes('missing_thumbnail') && isRendererThumbnailCapable(it.path)
    )
    const rendererThumbIdSet = new Set(rendererThumbItems.map(it => it.workspaceFileId))

    // 仅缺缩略图且已由后台渲染补图承接的文件不再重复进主分析队列；含其它缺口（OCR/正文/向量等）的文件仍进主队列
    let nonVideoItems = items.filter(it => {
      const otherReasons = it.missingReasons.filter(
        r =>
          r !== 'pending_video' &&
          !(r === 'missing_thumbnail' && rendererThumbIdSet.has(it.workspaceFileId))
      )
      return otherReasons.length > 0
    })

    if (options?.source === 'auto_idle') {
      if (options.shouldSkipItem) {
        rendererThumbItems = rendererThumbItems.filter(
          it => !options.shouldSkipItem!(it, capabilityFingerprint)
        )
        nonVideoItems = nonVideoItems.filter(
          it => !options.shouldSkipItem!(it, capabilityFingerprint)
        )
      }
      const batchLimit = Math.max(1, options.batchLimit ?? 30)
      if (nonVideoItems.length > batchLimit) {
        nonVideoItems = nonVideoItems.slice(0, batchLimit)
      }
    }

    const videoItems =
      isFreeTier || options?.skipVideoBackfillStart ? [] : items.filter(it => it.isPendingVideo)

    if (options?.isStillEligible && !options.isStillEligible()) {
      return { success: true, queued: 0, rendererThumbQueued: 0, nonVideoQueued: 0 }
    }

    const origin: 'auto' | 'manual' = options?.source === 'auto_idle' ? 'auto' : 'manual'
    let rendererThumbQueued = 0
    if (rendererThumbItems.length > 0) {
      const { rendererThumbnailBackfillService } =
        await import('../filesystem/renderer-thumbnail-backfill-service')
      if (options?.isStillEligible && !options.isStillEligible()) {
        return { success: true, queued: 0, rendererThumbQueued: 0, nonVideoQueued: 0 }
      }
      rendererThumbQueued = rendererThumbnailBackfillService.enqueue(
        rendererThumbItems.map(it => ({
          filePath: it.path,
          fileFingerprint: it.fileFingerprint,
          workspaceId,
          workspaceFileId: it.workspaceFileId,
          origin,
          missingReasons: it.missingReasons
        })),
        { forceRetry: options?.source !== 'auto_idle' }
      )
      if (options?.source === 'auto_idle' && rendererThumbQueued > 0) {
        options.onAutoDispatched?.(rendererThumbItems, capabilityFingerprint)
      }
    }

    if (nonVideoItems.length > 0) {
      if (options?.isStillEligible && !options.isStillEligible()) {
        return {
          success: true,
          queued: rendererThumbQueued,
          rendererThumbQueued,
          nonVideoQueued: 0
        }
      }
      options?.onAutoDispatched?.(nonVideoItems, capabilityFingerprint)
      await analysisQueueService.addItems(
        nonVideoItems.map(it => ({
          path: it.path,
          name: it.name,
          size: Number(it.fileSize ?? 0),
          type: 'file' as const,
          workspaceId
        })),
        true,
        { intent: options?.source === 'auto_idle' ? 'internal' : 'user' }
      )
    }
    if (options?.source !== 'auto_idle' && videoItems.length > 0 && nonVideoItems.length === 0) {
      await analysisQueueService.startVideoBackfill('manual_recovery', { byUser: true })
    }
    const queuedCount = new Set([
      ...rendererThumbItems.map(i => i.workspaceFileId),
      ...nonVideoItems.map(i => i.workspaceFileId),
      ...(options?.source === 'auto_idle' ? [] : videoItems.map(i => i.workspaceFileId))
    ]).size
    return {
      success: true,
      queued: queuedCount,
      rendererThumbQueued,
      nonVideoQueued: nonVideoItems.length
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn(LogCategory.SYSTEM, '[RecoveryQueue] 触发补全入队失败:', error)
    return { success: false, error: message }
  }
}
