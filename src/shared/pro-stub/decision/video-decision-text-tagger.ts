/**
 * Video Timeline `decision_text` Segment Tagging CE 存根（`@pro/decision/video-decision-text-tagger`）
 *
 * 与 Pro 版保持完全对称的导出符号与类型签名；开源社区版安全空操作降级。
 */

import type Database from 'better-sqlite3'
import type { DecisionRuntimePort } from '@runtime/ai/decision-runtime-port'

export const VIDEO_DECISION_TEXT_TAG_BATCH_SIZE = 12 as const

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
  viaParentCode: string | null
  confidence: number
  source: 'decision_text'
}

export interface TagVideoTextSegmentsOptions {
  db?: Database.Database
  workspaceId: string
  fileFingerprint: string
  fileId?: number
  port: DecisionRuntimePort
  candidateTags: readonly VideoDecisionCandidateTag[]
  fallbackSegments?: readonly VideoTextSegmentInput[]
  minApproveProbability?: number
  maxSegments?: number
  persist?: boolean
}

export interface TagVideoTextSegmentsResult {
  segmentsEvaluated: number
  writtenRows: DecisionTextChunkTagWriteRow[]
  degraded: boolean
  tier?: string
}

export function loadStage3TextSegments(
  _db: Database.Database,
  _workspaceId: string,
  _fileFingerprint: string,
  _maxSegments = 64
): VideoTextSegmentInput[] {
  return []
}

export function replaceDecisionTextChunkTagsInDb(
  _db: Database.Database,
  _fileId: number,
  _rows: readonly DecisionTextChunkTagWriteRow[]
): number {
  return 0
}

export async function tagVideoTextSegmentsWithDecision(
  _options: TagVideoTextSegmentsOptions
): Promise<TagVideoTextSegmentsResult> {
  return {
    segmentsEvaluated: 0,
    writtenRows: [],
    degraded: true
  }
}
