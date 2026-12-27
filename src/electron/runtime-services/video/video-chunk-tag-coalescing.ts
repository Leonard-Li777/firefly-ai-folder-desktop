/**
 * Source-aware video chunk tag interval coalescing (§2.5 / Ticket 05).
 *
 * Groups by `(tagCode, source)` so `source = 'visual'` and `source = 'decision_text'`
 * never collide or overwrite each other while keeping visual observations ordered first.
 * Reuses pure helpers from `@firefly/shared` without touching `apps/desktop/pro/**`.
 */

import {
  DEFAULT_MEDIAN_CHUNK_SPAN_SEC,
  compareVideoTagObservation,
  computeRawUnionDurationSec,
  computeTagGapToleranceSec,
  normalizeViaParentCode,
  type CoalescedTagInterval,
  type RawVideoChunkTagObservation
} from '@firefly/shared'

export const VIDEO_DECISION_TEXT_SOURCE = 'decision_text' as const
export const VIDEO_VISUAL_SOURCE = 'visual' as const
export const VIDEO_DECISION_TEXT_CHUNK_INDEX_OFFSET = 1_000_000

export interface CoalescedVideoTagGroupWithSource {
  tagCode: string
  viaParentCode: string
  source: string
  episodeCount: number
  frequency: number
  maxConfidence: number
  firstStartSec: number
  rawUnionDurationSec: number
  timestamps: CoalescedTagInterval[]
}

export function normalizeVideoChunkTagSource(source?: string | null): string {
  const normalized = (source ?? '').trim().toLowerCase()
  return normalized || VIDEO_VISUAL_SOURCE
}

export function getVideoChunkTagSourceOrder(source?: string | null): number {
  const normalized = normalizeVideoChunkTagSource(source)
  if (normalized === VIDEO_VISUAL_SOURCE) return 0
  if (normalized === VIDEO_DECISION_TEXT_SOURCE) return 2
  return 1
}

/**
 * Coalesces single-video chunk tag observations grouped by `(tagCode, source)`.
 * Prevents cross-source collision between `visual` and `decision_text`.
 */
export function coalesceTagIntervalsBySource(
  observations: ReadonlyArray<RawVideoChunkTagObservation>,
  opts?: {
    medianSpanSec?: number
    minConfidence?: number
  }
): CoalescedVideoTagGroupWithSource[] {
  if (observations.length === 0) return []
  const minConfidence = opts?.minConfidence ?? 0
  const gapToleranceSec = computeTagGapToleranceSec(
    opts?.medianSpanSec ?? DEFAULT_MEDIAN_CHUNK_SPAN_SEC
  )

  const byTagAndSource = new Map<
    string,
    { tagCode: string; source: string; chunkMap: Map<number, RawVideoChunkTagObservation> }
  >()

  for (const obs of observations) {
    if (
      !obs.tagCode ||
      !Number.isFinite(obs.confidence) ||
      obs.confidence < minConfidence ||
      !Number.isFinite(obs.startSec) ||
      !Number.isFinite(obs.endSec) ||
      obs.endSec < obs.startSec
    ) {
      continue
    }
    const source = normalizeVideoChunkTagSource(obs.source)
    const groupKey = `${obs.tagCode}\0${source}`
    let bucket = byTagAndSource.get(groupKey)
    if (!bucket) {
      bucket = { tagCode: obs.tagCode, source, chunkMap: new Map() }
      byTagAndSource.set(groupKey, bucket)
    }
    const existing = bucket.chunkMap.get(obs.chunkIndex)
    if (!existing || compareVideoTagObservation(obs, existing) < 0) {
      bucket.chunkMap.set(obs.chunkIndex, obs)
    }
  }

  const results: CoalescedVideoTagGroupWithSource[] = []
  for (const { tagCode, source, chunkMap } of byTagAndSource.values()) {
    const sorted = Array.from(chunkMap.values()).sort(
      (a, b) => a.startSec - b.startSec || a.endSec - b.endSec || a.chunkIndex - b.chunkIndex
    )
    if (sorted.length === 0) continue

    const rawUnionDurationSec = computeRawUnionDurationSec(sorted)

    let bestObs = sorted[0]
    for (let i = 1; i < sorted.length; i += 1) {
      if (compareVideoTagObservation(sorted[i], bestObs) < 0) {
        bestObs = sorted[i]
      }
    }

    const merged: CoalescedTagInterval[] = []
    let curr: CoalescedTagInterval = {
      chunkIndex: sorted[0].chunkIndex,
      bestChunkIndex: sorted[0].chunkIndex,
      startSec: sorted[0].startSec,
      endSec: sorted[0].endSec,
      confidence: sorted[0].confidence
    }

    for (let i = 1; i < sorted.length; i += 1) {
      const obs = sorted[i]
      const hasNaturalBreak = Boolean(obs.naturalBreakBefore)
      const gap = obs.startSec - curr.endSec
      if (!hasNaturalBreak && gap <= gapToleranceSec) {
        if (obs.endSec > curr.endSec) {
          curr.endSec = obs.endSec
        }
        if (obs.confidence > curr.confidence) {
          curr.confidence = obs.confidence
          curr.bestChunkIndex = obs.chunkIndex
        }
      } else {
        merged.push(curr)
        curr = {
          chunkIndex: obs.chunkIndex,
          bestChunkIndex: obs.chunkIndex,
          startSec: obs.startSec,
          endSec: obs.endSec,
          confidence: obs.confidence
        }
      }
    }
    merged.push(curr)

    results.push({
      tagCode,
      viaParentCode: normalizeViaParentCode(bestObs.viaParentCode),
      source,
      episodeCount: merged.length,
      frequency: merged.length,
      maxConfidence: bestObs.confidence,
      firstStartSec: merged[0].startSec,
      rawUnionDurationSec,
      timestamps: merged
    })
  }

  return results
}
