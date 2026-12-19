/**
 * WeMM Stage 3 分段结构化索引与双模检索归一化单源模块（Spec v1.7.2 FINAL LOCKED）
 *
 * 职责：
 * 1. `normalizeStage3Segments`：校验并定点量化 `stage3_summary_json.segments`，保留原始数组下标作为 `segIndex`；
 * 2. `replaceStage3SegmentIndex`：按 `(workspace_id, file_fingerprint)` 原子先删后插 `video_av_segment_index`；
 * 3. `pickMainContentDescriptionFromStage3`：纯展示层掐头去尾概述派生（绝不回写 `files.description`）；
 * 4. `normalizeStage3SearchQuery` & `classifyStage3ColumnMatch`：按 Token 码点分级的双模检索归一化与原始词列归属判定。
 */

import type { Database } from 'better-sqlite3'

export interface NormalizedStage3Segment {
  segIndex: number
  startSec: number
  endSec: number
  summary: string
  speechText: string
}

export interface NormalizedStage3SearchQuery {
  rawTokens: string[]
  longTokens: string[]
  shortTokens: string[]
  /** 仅当 `longTokens.length > 0` 时非空，逐词双引号包裹并以 ` AND ` 连接 */
  ftsMatchExpr: string | null
  /** 每个 `shortTokens` 对应的 `%escaped%` LIKE 模式（配合 `ESCAPE '\'`） */
  shortLikePatterns: string[]
}

export type Stage3ColumnMatchKind = 'summary' | 'speech' | 'both'

function roundSec(val: number): number {
  return Math.round(val * 100) / 100
}

export function normalizeStage3Segments(rawSegments: unknown): NormalizedStage3Segment[] {
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    return []
  }

  const out: NormalizedStage3Segment[] = []
  for (let i = 0; i < rawSegments.length; i++) {
    const item = rawSegments[i] as Record<string, unknown> | null | undefined
    if (!item || typeof item !== 'object') continue

    const rawStart =
      typeof item.startSec === 'number'
        ? item.startSec
        : typeof item.start_sec === 'number'
          ? item.start_sec
          : Number.NaN
    const rawEnd =
      typeof item.endSec === 'number'
        ? item.endSec
        : typeof item.end_sec === 'number'
          ? item.end_sec
          : Number.NaN

    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue
    const startSec = roundSec(rawStart)
    const endSec = roundSec(rawEnd)
    if (startSec < 0 || endSec <= startSec) continue

    const summary = typeof item.summary === 'string' ? item.summary.trim() : ''
    const rawSpeech =
      typeof item.speechText === 'string'
        ? item.speechText
        : typeof item.speech_text === 'string'
          ? item.speech_text
          : ''
    const speechText = rawSpeech.trim()

    if (!summary && !speechText) continue

    out.push({
      segIndex: i,
      startSec,
      endSec,
      summary,
      speechText
    })
  }
  return out
}

/**
 * 在当前连接/事务内按 `(workspace_id, file_fingerprint)` 整体先删后插 `video_av_segment_index`。
 * 外部内容 FTS5 `video_av_segment_fts` 由 `trg_video_av_seg_fts_ai/ad` 触发器原子同步。
 */
export function replaceStage3SegmentIndex(
  db: Database,
  workspaceId: string | number,
  fileFingerprint: string,
  segments: readonly NormalizedStage3Segment[]
): number {
  const wsId = String(workspaceId)
  const runReplace = () => {
    db.prepare(
      'DELETE FROM video_av_segment_index WHERE workspace_id = ? AND file_fingerprint = ?'
    ).run(wsId, fileFingerprint)

    if (segments.length === 0) return 0

    const insertStmt = db.prepare(
      `INSERT INTO video_av_segment_index (
        workspace_id, file_fingerprint, seg_index, start_sec, end_sec, summary, speech_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    let inserted = 0
    for (const seg of segments) {
      insertStmt.run(
        wsId,
        fileFingerprint,
        seg.segIndex,
        seg.startSec,
        seg.endSec,
        seg.summary,
        seg.speechText
      )
      inserted++
    }
    return inserted
  }

  if (db.inTransaction) {
    return runReplace()
  }
  return db.transaction(runReplace)()
}

/**
 * 纯展示层掐头去尾概述派生（绝不回写 `files.description`）：
 * - 3 段及以上且 `videoDurationSec >= 60`：跳过片头（`valid[0]`）与片尾，取 `valid[1].summary`；
 * - 短视频（`< 60s` 或 `<= 2` 段）：取 `valid[0].summary`。
 */
export function pickMainContentDescriptionFromStage3(
  segments: ReadonlyArray<{ summary?: string | null; startSec?: number }>,
  videoDurationSec: number
): string | null {
  if (!Array.isArray(segments) || segments.length === 0) return null
  const ordered = [...segments].sort((a, b) => (a.startSec ?? 0) - (b.startSec ?? 0))
  const valid = ordered
    .map(s => (typeof s.summary === 'string' ? s.summary.trim() : ''))
    .filter(s => s.length > 0)

  if (valid.length === 0) return null
  if (valid.length >= 3 && Number.isFinite(videoDurationSec) && videoDurationSec >= 60) {
    return valid[1]
  }
  return valid[0]
}

export function escapeSqlLikePattern(token: string): string {
  return token.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

function escapeFts5DoubleQuotedTerm(token: string): string {
  return `"${token.replace(/"/g, '""')}"`
}

export function normalizeStage3SearchQuery(query: string): NormalizedStage3SearchQuery {
  const trimmed = typeof query === 'string' ? query.trim() : ''
  if (!trimmed) {
    return {
      rawTokens: [],
      longTokens: [],
      shortTokens: [],
      ftsMatchExpr: null,
      shortLikePatterns: []
    }
  }

  const rawTokens = trimmed.split(/\s+/).filter(t => t.length > 0)
  const longTokens: string[] = []
  const shortTokens: string[] = []

  for (const tok of rawTokens) {
    const codePoints = Array.from(tok).length
    if (codePoints >= 3) {
      longTokens.push(tok)
    } else if (codePoints >= 1) {
      shortTokens.push(tok)
    }
  }

  const ftsMatchExpr =
    longTokens.length > 0 ? longTokens.map(escapeFts5DoubleQuotedTerm).join(' AND ') : null
  const shortLikePatterns = shortTokens.map(t => `%${escapeSqlLikePattern(t)}%`)

  return {
    rawTokens,
    longTokens,
    shortTokens,
    ftsMatchExpr,
    shortLikePatterns
  }
}

function asciiLower(str: string): string {
  return str.replace(/[A-Z]/g, ch => ch.toLowerCase())
}

/**
 * 使用转义前原始 token 集合（ASCII 大小写折叠）判定命中列归属：
 * - 全部 token 仅命中 summary → `'summary'`
 * - 全部 token 仅命中 speech_text → `'speech'`
 * - 两列各自均满足，或 token 跨列分布满足 → `'both'`
 * - 未命中 → `null`
 */
export function classifyStage3ColumnMatch(
  summary: string,
  speechText: string,
  rawTokens: readonly string[]
): Stage3ColumnMatchKind | null {
  if (rawTokens.length === 0) return null
  const foldedSummary = asciiLower(summary || '')
  const foldedSpeech = asciiLower(speechText || '')
  const foldedTokens = rawTokens.map(asciiLower)

  const allInSummary = foldedTokens.every(t => foldedSummary.includes(t))
  const allInSpeech = foldedTokens.every(t => foldedSpeech.includes(t))

  if (allInSummary && allInSpeech) return 'both'
  if (allInSummary) return 'summary'
  if (allInSpeech) return 'speech'

  const allAcrossBoth = foldedTokens.every(
    t => foldedSummary.includes(t) || foldedSpeech.includes(t)
  )
  return allAcrossBoth ? 'both' : null
}

/**
 * 预览端轻量 Stage 3 摘要查询（Spec §3.3）：
 * - 强制显式 workspaceId 隔离（缺失或非法直接返回 null，严禁跨工作区兜底）
 * - 直接复用单一读源 readStage3SummaryForFile（无读路径 Pro→Free 门控）
 */
export async function resolveVideoStage3SummaryByFilePath(
  db: any,
  filePath: string,
  workspaceId?: number | null
) {
  if (!db || typeof filePath !== 'string' || !filePath.trim()) return null
  if (workspaceId === undefined || workspaceId === null) return null
  const parsedWorkspaceId = Number(workspaceId)
  if (!Number.isFinite(parsedWorkspaceId) || parsedWorkspaceId <= 0) return null

  const normalizedPath = filePath.trim()
  const row = db
    .prepare(
      'SELECT file_fingerprint FROM workspace_files WHERE workspace_id = ? AND lower(path) = lower(?) LIMIT 1'
    )
    .get(parsedWorkspaceId, normalizedPath) as { file_fingerprint?: string | null } | undefined

  if (!row?.file_fingerprint) return null

  const { readStage3SummaryForFile } =
    await import('../filesystem/virtual-directory-service/HybridSearchArbiter')
  return readStage3SummaryForFile(db, parsedWorkspaceId, row.file_fingerprint)
}
