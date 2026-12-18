/**
 * WeMM Route 5 检索融合适配层（连接 `HybridSearchArbiter.searchHybrid` 与 `searchWeMMDualRoute`）
 *
 * 职责：
 * - 0ms 门控判断当前工作区是否具备已提交的 WeMM Stage 2 v5 向量；
 * - 复用 `getAvEnhanceIpcRuntime()` 挂载的 `engineClient` / `orchestrator` / `dao`，
 *   经 `omniClient.searchVectors(..., { encoderFilter: [5] })` 召回 20s 切片向量；
 * - 经 `filterMembersFromBase` 与当前目录/标签过滤条件求交，杜绝跨子目录/跨标签泄漏；
 * - 将 `fuseWeMMTwoStageFileRrf` 的双路重排结果与 `topAnchors` 精确时间锚点并入 `vecRankMap`，
 *   供前端 `SearchListCard` 与 `FilePreviewPanel` 展示并跳轴定位。
 */

import type Database from 'better-sqlite3'
import { logger, LogCategory } from '@firefly/shared'
import { WEMM_CHUNK_WINDOW_SEC } from '@firefly/core-engine/av-enhance/wemm-config-resolver'
import {
  WEMM_ENCODER_ID,
  parseWeMMVectorKey
} from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import { getRegisteredAvEnhanceRuntime } from '../../ai/av-enhance-runtime-registry'
import { omniClient } from '../../../services/omni-client'
import type { VectorMatch } from './hybrid-search-host'
import type { ResolvedSearchThresholds } from './hybrid-search-constants'
import type {
  WeMMDualRouteFileHit,
  WeMMDualRouteSearchResult,
  WeMMRoute5Provider
} from './HybridSearchArbiter'

export type VecRankEntry = {
  rank: number
  score: number
  matchedChunk?: VectorMatch['matchedChunk']
  matchedChunks?: VectorMatch['matchedChunks']
}

export function hasWorkspaceWeMMV5Vectors(db: Database.Database, workspaceId: string): boolean {
  try {
    const row = db
      .prepare(
        `SELECT 1 AS hit FROM video_av_enhancements
         WHERE workspace_id = ? AND stage2_committed_chunk_count > 0
         LIMIT 1`
      )
      .get(workspaceId) as { hit?: number } | undefined
    return Boolean(row?.hit)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!msg.includes('no such table')) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[WeMMSearchIntegration] 查询工作区 v5 向量存在性失败 (workspace=${workspaceId}): ${msg}`
      )
    }
    return false
  }
}

export function mergeWeMMDualRouteIntoVecRankMap(
  vecRankMap: Map<string, VecRankEntry>,
  dualRouteHits: WeMMDualRouteFileHit[]
): void {
  if (dualRouteHits.length === 0) return

  const previousEntries = new Map(vecRankMap)
  vecRankMap.clear()

  let nextRank = 1
  for (const hit of dualRouteHits) {
    const existing = previousEntries.get(hit.fileFingerprint)
    const wemmChunks: NonNullable<VectorMatch['matchedChunks']> = hit.topAnchors.map(a => ({
      chunkIndex: a.chunkIdx,
      startSec: a.anchorSec,
      endSec: a.anchorSec + WEMM_CHUNK_WINDOW_SEC,
      similarity: a.score
    }))

    let mergedChunks: VectorMatch['matchedChunks'] = existing?.matchedChunks
    if (wemmChunks.length > 0) {
      const byStart = new Map<number, NonNullable<VectorMatch['matchedChunks']>[number]>()
      for (const c of existing?.matchedChunks ?? []) {
        byStart.set(Math.round(c.startSec), c)
      }
      for (const c of wemmChunks) {
        const key = Math.round(c.startSec)
        const prev = byStart.get(key)
        if (!prev || c.similarity > prev.similarity) {
          byStart.set(key, c)
        }
      }
      mergedChunks = Array.from(byStart.values()).sort((a, b) => a.startSec - b.startSec)
    }

    let bestChunk: VectorMatch['matchedChunk'] = existing?.matchedChunk
    if (mergedChunks && mergedChunks.length > 0) {
      bestChunk = mergedChunks.reduce((best, cur) =>
        cur.similarity > best.similarity ? cur : best
      )
    }

    const bestScore = Math.max(existing?.score ?? 0, hit.topAnchors[0]?.score ?? 0, hit.rrfScore)

    vecRankMap.set(hit.fileFingerprint, {
      rank: nextRank++,
      score: bestScore,
      matchedChunk: bestChunk,
      matchedChunks: mergedChunks
    })
  }

  for (const [fp, entry] of previousEntries) {
    if (!vecRankMap.has(fp)) {
      vecRankMap.set(fp, {
        ...entry,
        rank: nextRank++
      })
    }
  }
}

export async function tryAugmentVecRankMapWithWeMMRoute5(params: {
  db: Database.Database
  workspaceId: number
  keyword: string
  poolSize: number
  thresholds: ResolvedSearchThresholds
  vectorResult: VectorMatch[] | null
  vecRankMap: Map<string, VecRankEntry>
  whereClauses: string[]
  queryParams: unknown[]
  filterMembersFromBase: (
    fingerprints: string[],
    whereClauses: string[],
    queryParams: unknown[]
  ) => Set<string>
  searchWeMMDualRoute: (req: {
    workspaceId: string | number
    query: string
    topK?: number
    dao?: any
    provider: WeMMRoute5Provider
  }) => Promise<WeMMDualRouteSearchResult>
}): Promise<void> {
  const runtime = getRegisteredAvEnhanceRuntime()
  if (!runtime || runtime.db !== params.db || !runtime.embedQueryText) {
    return
  }

  const wsKey = String(params.workspaceId)
  const provider: WeMMRoute5Provider = {
    isWaveActive: () => runtime.isWaveActive?.() ?? false,
    isWeMMWarmResident: () => runtime.isWeMMWarmResident?.() ?? false,
    hasWorkspaceV5Vectors: wsId => hasWorkspaceWeMMV5Vectors(params.db, wsId),
    searchRoute4Vectors: async () =>
      (params.vectorResult ?? []).map(v => ({
        fileFingerprint: v.fileFingerprint,
        score: v.score
      })),
    searchRoute5Vectors: async (query, topK) => {
      const embedRes = await runtime.embedQueryText!({
        text: query,
        workspaceId: wsKey
      })
      if (!embedRes.embedding || embedRes.embedding.length === 0) {
        return []
      }
      const searchRes = await omniClient.searchVectors(embedRes.embedding, topK, {
        encoderFilter: [WEMM_ENCODER_ID],
        threshold: params.thresholds.omniVectorPushdown,
        workspaceId: params.workspaceId
      })
      if (!searchRes || !Array.isArray(searchRes.matches) || searchRes.matches.length === 0) {
        return []
      }

      const rawCandidates = searchRes.matches.map(m => {
        const parsed = parseWeMMVectorKey(m.fileFingerprint)
        return {
          vectorKey: m.fileFingerprint,
          fileFingerprint: parsed?.fileFingerprint ?? m.fileFingerprint,
          chunkIdx: parsed?.chunkIdx,
          score: m.score
        }
      })

      const uniqueFps = Array.from(
        new Set(rawCandidates.map(c => c.fileFingerprint).filter(Boolean))
      )
      if (uniqueFps.length === 0) return []
      const allowedScopeSet = params.filterMembersFromBase(
        uniqueFps,
        params.whereClauses,
        params.queryParams
      )
      return rawCandidates.filter(c => allowedScopeSet.has(c.fileFingerprint))
    }
  }

  try {
    const dualRoute = await params.searchWeMMDualRoute({
      workspaceId: wsKey,
      query: params.keyword,
      topK: params.poolSize,
      dao: runtime.dao,
      provider
    })
    if (dualRoute.active_routes.includes(5) && dualRoute.hits.length > 0) {
      mergeWeMMDualRouteIntoVecRankMap(params.vecRankMap, dualRoute.hits)
    }
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[WeMMSearchIntegration] Phase 2 WeMM Route 5 融合异常降级 (workspace=${wsKey}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
}
