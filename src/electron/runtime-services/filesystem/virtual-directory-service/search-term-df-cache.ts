/**
 * 工作区高频泛词 O(1) 快照缓存（Search Term DF Snapshot Cache）
 * apps/desktop/src/electron/runtime-services/filesystem/virtual-directory-service/search-term-df-cache.ts
 *
 * 独立薄模块（严禁膨胀 HybridSearchArbiter.ts）：
 * - 外层按 db 实例 WeakMap 隔离（与 dimensionGroupsCacheByDb 同构，防单测多 :memory: DB 串扰）；
 * - 内层按 `${workspaceId ?? 'global'}:${aliasLocale}` 缓存 TTL 5 分钟的高频词集合；
 * - 单次 GROUP BY ... HAVING 仅缓存命中率 > 25% 且 totalDocs >= 50 的工作区高频词（通常 5–30 词，内存天然有界）；
 * - 失效钩子挂载至 TagTreeQuery.invalidateDimensionGroupsCache()；
 * - 异常时显式 logger.warn 上报并降级为空集合（严禁静默吞错）。
 */

import type Database from 'better-sqlite3'
import {
  LogCategory,
  logger,
  SEARCH_HIGH_FREQ_CUTOFF,
  SEARCH_MIN_DOCS_FOR_DF_CUTOFF
} from '@firefly/shared'

interface HighFreqCacheEntry {
  terms: ReadonlySet<string>
  expiresAt: number
}

const DF_CACHE_TTL_MS = 5 * 60 * 1000
const EMPTY_HIGH_FREQ_SET: ReadonlySet<string> = new Set<string>()

const highFreqCacheByDb = new WeakMap<object, Map<string, HighFreqCacheEntry>>()

function getDbCacheMap(db: object): Map<string, HighFreqCacheEntry> {
  let map = highFreqCacheByDb.get(db)
  if (!map) {
    map = new Map<string, HighFreqCacheEntry>()
    highFreqCacheByDb.set(db, map)
  }
  return map
}

function makeCacheKey(workspaceId: number | undefined, aliasLocale: string): string {
  return `${workspaceId ?? 'global'}:${aliasLocale}`
}

/**
 * 清空指定 DB 实例的工作区高频词快照缓存（挂载于 TagTreeQuery.invalidateDimensionGroupsCache）
 */
export function invalidateWorkspaceTermDfCache(db?: object, workspaceId?: number): void {
  if (!db) return
  const map = highFreqCacheByDb.get(db)
  if (!map) return
  if (workspaceId === undefined) {
    map.clear()
    return
  }
  const prefix = `${workspaceId}:`
  for (const key of Array.from(map.keys())) {
    if (key.startsWith(prefix) || key.startsWith('global:')) {
      map.delete(key)
    }
  }
}

/**
 * 获取工作区高频泛词 O(1) 快照集合（DF / totalDocs > cutoff 且 totalDocs >= minDocs）。
 * 查询失败时显式 logger.warn 并返回空集合，不阻断主检索链路。
 */
export function getWorkspaceHighFreqTerms(
  db: Database.Database,
  workspaceId: number | undefined,
  aliasLocale: string,
  options?: { cutoff?: number; minDocs?: number }
): ReadonlySet<string> {
  const cacheMap = getDbCacheMap(db)
  const key = makeCacheKey(workspaceId, aliasLocale)
  const now = Date.now()
  const cached = cacheMap.get(key)
  if (cached && cached.expiresAt > now) {
    return cached.terms
  }

  const cutoff = options?.cutoff ?? SEARCH_HIGH_FREQ_CUTOFF
  const minDocs = options?.minDocs ?? SEARCH_MIN_DOCS_FOR_DF_CUTOFF

  try {
    const wsFilter = workspaceId !== undefined ? 'AND wf.workspace_id = ?' : ''
    const totalParams = workspaceId !== undefined ? [workspaceId] : []
    const totalRow = db
      .prepare(
        `
        SELECT COUNT(DISTINCT wf.file_fingerprint) AS cnt
        FROM workspace_files wf
        WHERE wf.is_ignored = 0
          AND wf.is_analyzed = 1
          AND wf.file_fingerprint IS NOT NULL
          ${wsFilter}
      `
      )
      .get(...totalParams) as { cnt?: number } | undefined

    const totalDocs = Number(totalRow?.cnt ?? 0)
    if (!Number.isFinite(totalDocs) || totalDocs < minDocs) {
      cacheMap.set(key, { terms: EMPTY_HIGH_FREQ_SET, expiresAt: now + DF_CACHE_TTL_MS })
      return EMPTY_HIGH_FREQ_SET
    }

    const thresholdCount = totalDocs * cutoff
    const aggParams: unknown[] = []
    aggParams.push(aliasLocale)
    if (workspaceId !== undefined) aggParams.push(workspaceId)
    if (workspaceId !== undefined) aggParams.push(workspaceId)
    aggParams.push(thresholdCount)

    const rows = db
      .prepare(
        `
        WITH term_hits(term, fp) AS (
          SELECT LOWER(TRIM(ta.lemma)) AS term, wf.file_fingerprint AS fp
          FROM workspace_files wf
          JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
          JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
          JOIN tag_aliases ta ON ta.tag_code = tpa.ancestor_code AND ta.locale = ?
          WHERE wf.is_ignored = 0
            AND wf.is_analyzed = 1
            AND wf.file_fingerprint IS NOT NULL
            ${wsFilter}
          UNION ALL
          SELECT LOWER(TRIM(ftp.name)) AS term, wf.file_fingerprint AS fp
          FROM workspace_files wf
          JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
          JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
          JOIN file_tags_private ftp ON ftp.code = tpa.ancestor_code
          WHERE wf.is_ignored = 0
            AND wf.is_analyzed = 1
            AND wf.file_fingerprint IS NOT NULL
            ${wsFilter}
        )
        SELECT term
        FROM term_hits
        WHERE term IS NOT NULL AND term != ''
        GROUP BY term
        HAVING COUNT(DISTINCT fp) > ?
      `
      )
      .all(...aggParams) as Array<{ term: string }>

    const highFreqSet = new Set<string>()
    for (const r of rows) {
      if (r.term) highFreqSet.add(r.term.normalize('NFKC').trim().toLowerCase())
    }
    cacheMap.set(key, { terms: highFreqSet, expiresAt: now + DF_CACHE_TTL_MS })
    return highFreqSet
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[SearchTermDfCache] 工作区高频词快照统计失败，降级为空集合:',
      msg
    )
    return EMPTY_HIGH_FREQ_SET
  }
}
