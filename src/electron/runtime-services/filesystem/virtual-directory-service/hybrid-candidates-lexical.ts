/**
 * 混合检索词汇候选召回模块（Lexical Candidates）
 * apps/desktop/src/electron/runtime-services/filesystem/virtual-directory-service/hybrid-candidates-lexical.ts
 *
 * 自 HybridSearchArbiter.ts 物理拆出：
 * - 精确标识符短语召回（queryExactPhraseCandidates）
 * - 中文双字受控概念倒排点查快道（queryShortHanInvertedIndexCandidates）
 * - 原生 FTS5 字面路 + 热字段 LIKE 降级（queryFtsCandidates）
 * - 受控/私有标签 B-tree 联合路由（queryTagBTreeCandidates）
 * - 工作区目录路径反查 workspaceId（resolveWorkspaceIdFromPath）
 *
 * 核心不变量：禁止静默降级（所有 catch 必 logger.warn）、原生路径分隔符不转换。
 */

import type Database from 'better-sqlite3'
import {
  LogCategory,
  logger,
  CONTROLLED_CONCEPTS,
  analyzeSearchQuery,
  escapeLikeLiteral,
  getSearchStopwordsSet
} from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { normalizeSupportedLocale } from '../../database/database'
import { getWorkspaceHighFreqTerms } from './search-term-df-cache'
import {
  FILES_META_FTS_BM25_WEIGHTS,
  FILES_BODY_FTS_BM25_WEIGHTS,
  FILES_PINYIN_FTS_BM25_WEIGHTS,
  FTS_LAYER_WEIGHTS,
  SHORT_HAN_INVERTED_MIN_HITS,
  SHORT_HAN_TOKEN_PATTERN
} from './hybrid-search-constants'
import type {
  HybridSearchHost,
  MatchedChunkItem,
  Stage3SegmentMatchHit,
  VectorMatch
} from './hybrid-search-host'
import {
  classifyStage3ColumnMatch,
  normalizeStage3SearchQuery
} from '../../ai/stage3-segment-index'

/**
 * 包装精确短语查询字符串，转义内部引号并包裹双引号
 */
export function formatExactPhraseQuery(id: string): string {
  const safe = id.replace(/"/g, '""')
  return `"${safe}"`
}

/**
 * 清洗 FTS5 MATCH 查询语法干扰字符，避免 trigram 索引语法异常
 * 若输入为已转义且成对包装的精确短语查询（如 "INV-2026-088"），予以安全保留
 */
export function sanitizeFtsQuery(query: string): string {
  const trimmed = query.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 2) {
    const inner = trimmed.slice(1, -1)
    const innerQuotes = inner.match(/"/g)?.length ?? 0
    if (innerQuotes === 0 || innerQuotes % 2 === 0) {
      const safeInner = inner.replace(/[*^()]/g, ' ')
      return `"${safeInner}"`
    }
  }
  const cleaned = query
    .replace(/["*^()\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || query.trim()
}

/**
 * 从目录路径解析工作区 ID（双字短词倒排点查快道的隔离依据，Ticket 09 / Spec §4.8）。
 * 依次尝试 workspaces 根路径与 workspace_directories 子目录路径精确匹配；
 * 查询失败时显式上报并返回 undefined（调用方安全跳过快道走 LIKE 兜底，禁止静默降级）。
 */
export function resolveWorkspaceIdFromPath(
  db: Database.Database,
  workspaceDirectoryPath?: string
): number | undefined {
  if (!workspaceDirectoryPath) return undefined
  try {
    const rootRow = db
      .prepare('SELECT workspace_id FROM workspaces WHERE path = ? LIMIT 1')
      .get(workspaceDirectoryPath) as { workspace_id: number } | undefined
    if (rootRow?.workspace_id !== undefined) return rootRow.workspace_id
    const dirRow = db
      .prepare('SELECT workspace_id FROM workspace_directories WHERE path = ? LIMIT 1')
      .get(workspaceDirectoryPath) as { workspace_id: number } | undefined
    return dirRow?.workspace_id
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 解析工作区 ID 失败，双字短词倒排点查快道安全跳过（走 LIKE 兜底）: ',
      msg
    )
    return undefined
  }
}

/**
 * Phase 1 真实文件名（workspace_files.name）直达召回通道：
 * 独立于 FTS5 trigram 分词与标识符正则探针，直接按物理文件名精确/前缀/子串命中召回已分析文件，
 * 避免含括号/点号/短数字的文件名（如 "(8).mp4"）因分词或标签并集截断而漏进仲裁候选池。
 */
export function queryRealFilenameCandidates(
  db: Database.Database,
  keyword: string,
  whereClauses: string[],
  queryParams: any[],
  poolSize: number
): string[] {
  const trimmed = (keyword || '').trim()
  if (!trimmed) return []
  try {
    const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : ''
    const escaped = escapeLikeLiteral(trimmed)
    const exactStemPrefix = `${escaped}.%`
    const prefixPattern = `${escaped}%`
    const containsPattern = `%${escaped}%`

    const matchCondition =
      trimmed.length >= 2
        ? `LOWER(wf.name) LIKE LOWER(?) ESCAPE '\\'`
        : `(LOWER(wf.name) = LOWER(?) OR LOWER(wf.name) LIKE LOWER(?) ESCAPE '\\')`
    const matchParams = trimmed.length >= 2 ? [containsPattern] : [trimmed, exactStemPrefix]

    const rows = db
      .prepare(
        `
        SELECT wf.file_fingerprint AS file_fingerprint,
               MIN(CASE
                 WHEN LOWER(wf.name) = LOWER(?) THEN 0
                 WHEN LOWER(wf.name) LIKE LOWER(?) ESCAPE '\\' THEN 1
                 ELSE 2
               END) AS match_tier,
               MIN(LENGTH(wf.name)) AS min_name_len
        FROM workspace_files wf
        LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
        WHERE wf.file_fingerprint IS NOT NULL
          AND wf.is_analyzed = 1
          AND ${matchCondition}
          ${extraWhere}
        GROUP BY wf.file_fingerprint
        ORDER BY match_tier ASC, min_name_len ASC, MAX(wf.id) DESC
        LIMIT ?
      `
      )
      .all(trimmed, prefixPattern, ...matchParams, ...queryParams, poolSize) as Array<{
      file_fingerprint: string
    }>
    return rows.map(r => r.file_fingerprint)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 真实文件名直达召回失败，降级继续: ',
      msg
    )
    return []
  }
}

/** 精确标识符候选（按 FTS5 短语 BM25 + 文件名精确匹配），返回匹配指纹列表 */
export function queryExactPhraseCandidates(
  db: Database.Database,
  identifiers: string[],
  whereClauses: string[],
  queryParams: any[],
  poolSize: number,
  enablePinyin = true
): string[] {
  if (identifiers.length === 0) return []
  try {
    const ftsTable = db
      .prepare(
        "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name IN ('files_meta_fts','files_body_fts')"
      )
      .get() as { c: number } | undefined
    // 探针必须要求两张虚表都存在；{c:0}/{c:1} 仍走 FTS 会抛 no such table。
    const ftsReady = (ftsTable?.c ?? 0) === 2
    const results: string[] = []
    const seen = new Set<string>()

    const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : ''
    const pinyinUnionSql = enablePinyin
      ? `
              UNION ALL
              SELECT rowid, ${FTS_LAYER_WEIGHTS.pinyin} / (1 + ABS(bm25(files_pinyin_fts, ${FILES_PINYIN_FTS_BM25_WEIGHTS.join(', ')})))
              FROM files_pinyin_fts WHERE files_pinyin_fts MATCH ?`
      : ''

    for (const id of identifiers) {
      if (ftsReady) {
        const phraseQuery = sanitizeFtsQuery(formatExactPhraseQuery(id))
        const phraseParams = enablePinyin
          ? [phraseQuery, phraseQuery, phraseQuery]
          : [phraseQuery, phraseQuery]
        const rows = db
          .prepare(
            `
            WITH fts_hits(rid, score) AS (
              SELECT rowid, 1.0 / (1 + ABS(bm25(files_meta_fts, ${FILES_META_FTS_BM25_WEIGHTS.join(', ')})))
              FROM files_meta_fts WHERE files_meta_fts MATCH ?${pinyinUnionSql}
              UNION ALL
              SELECT rowid, ${FTS_LAYER_WEIGHTS.body} / (1 + ABS(bm25(files_body_fts, ${FILES_BODY_FTS_BM25_WEIGHTS.join(', ')})))
              FROM files_body_fts WHERE files_body_fts MATCH ?
            )
            SELECT f.file_fingerprint AS file_fingerprint
            FROM fts_hits h
            JOIN files f ON f.id = h.rid
            JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
            WHERE 1 = 1 ${extraWhere}
            GROUP BY f.file_fingerprint
            ORDER BY MAX(h.score) DESC
            LIMIT ?
          `
          )
          .all(...phraseParams, ...queryParams, poolSize) as Array<{
          file_fingerprint: string
        }>
        for (const r of rows) {
          if (!seen.has(r.file_fingerprint)) {
            seen.add(r.file_fingerprint)
            results.push(r.file_fingerprint)
          }
        }
      }

      const escapedId = `%${id.replace(/([%_\\])/g, '\\$1')}%`
      const nameRows = db
        .prepare(
          `
          SELECT wf.file_fingerprint AS file_fingerprint
          FROM workspace_files wf
          LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
          WHERE (wf.name LIKE ? ESCAPE '\\' OR f.smart_name LIKE ? ESCAPE '\\')
            ${extraWhere}
          LIMIT ?
        `
        )
        .all(escapedId, escapedId, ...queryParams, poolSize) as Array<{
        file_fingerprint: string
      }>
      for (const r of nameRows) {
        if (!seen.has(r.file_fingerprint)) {
          seen.add(r.file_fingerprint)
          results.push(r.file_fingerprint)
        }
      }
    }
    return results.slice(0, poolSize)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 精确标识符候选查询失败: ',
      msg
    )
    return []
  }
}

/**
 * 中文双字受控概念倒排点查快道（Ticket 09 / Spec §4.8，严格遵循 AGENTS.md §2.3 受控概念铁律）：
 * Step 1: TS 内存 Ingress 归一化 —— 从静态强类型 CONTROLLED_CONCEPTS 字典点查受控 code，
 *         禁止任何数据库层自然语言模糊比对；
 * Step 2: 私有标签映射点查 —— `SELECT code FROM file_tags_private WHERE name = ?`；
 * Step 3: 带工作区隔离的高性能倒排点查 —— 命中物理索引 idx_file_tag_relations_tag(tag_code, file_fingerprint)，
 *         耗时 <3ms，结果严格限定当前 workspace_id。
 * 返回 null 表示快道失败（调用方继续 LIKE 兜底），空数组表示确认无受控码可用。
 */
export function queryShortHanInvertedIndexCandidates(
  db: Database.Database,
  shortHanTokens: string[],
  workspaceId: number,
  poolSize: number
): string[] | null {
  try {
    const targetCodes = new Set<string>()
    for (const token of shortHanTokens) {
      // Step 1: 受控概念内存字典点查（Ingress 归一化为受控 code，绝不落入 SQL 模糊比对）
      const conceptCode = CONTROLLED_CONCEPTS[token as keyof typeof CONTROLLED_CONCEPTS]
      if (conceptCode) targetCodes.add(conceptCode)
      // Step 2: 私有标签映射点查（用户自定义/动态扩展标签的显示名 → 受控 code；走 COLLATE NOCASE 索引避免全表扫描）
      const privRow = db
        .prepare(
          'SELECT code FROM file_tags_private WHERE name = ? COLLATE NOCASE AND name = ? LIMIT 1'
        )
        .get(token, token) as { code: string } | undefined
      if (privRow?.code) targetCodes.add(privRow.code)
    }
    if (targetCodes.size === 0) return []

    // Step 3: 带工作区隔离的倒排点查（DISTINCT 去重同指纹多路径引用，严格 workspace_id 边界）
    const codes = Array.from(targetCodes)
    const placeholders = codes.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT DISTINCT r.file_fingerprint AS file_fingerprint
         FROM file_tag_relations r
         JOIN workspace_files wf ON wf.file_fingerprint = r.file_fingerprint
         WHERE r.tag_code IN (${placeholders}) AND wf.workspace_id = ?
         LIMIT ?`
      )
      .all(...codes, workspaceId, poolSize) as Array<{ file_fingerprint: string }>
    return rows.map(r => r.file_fingerprint)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 双字短词倒排点查快道失败，降级进入多列 LIKE 召回: ',
      msg
    )
    return null
  }
}

/**
 * Issue 03 Step 3：受控/本地标签名 → tag_path_ancestors → file_tag_relations 的 B-tree 联合路由。
 * 与三路 FTS 命中取并集，独立成路以便标签名被正文误命中时仍能召回真正挂载该标签的文件。
 */
export function queryTagBTreeCandidates(
  db: Database.Database,
  tokens: string[],
  extraWhere: string,
  queryParams: any[],
  poolSize: number,
  resolvedAliasLocale?: string
): string[] {
  try {
    const safeTokens = Array.from(new Set(tokens)).slice(0, 8).filter(Boolean)
    if (safeTokens.length === 0) return []
    const aliasLike = safeTokens.map(() => "lemma LIKE ? ESCAPE '\\'").join(' OR ')
    const privateLike = safeTokens.map(() => "name LIKE ? ESCAPE '\\'").join(' OR ')
    const patterns = safeTokens.map(token => `%${token.replace(/([%_\\])/g, '\\$1')}%`)
    let aliasLocale = resolvedAliasLocale || 'zh-CN'
    if (!resolvedAliasLocale) {
      try {
        aliasLocale = normalizeSupportedLocale(
          ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
        )
      } catch (error) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearch] 读取 DEFAULT_LANGUAGE 失败，回退 zh-CN:',
          error
        )
        aliasLocale = normalizeSupportedLocale('zh-CN')
      }
    }
    const rows = db
      .prepare(
        `
        SELECT DISTINCT f.file_fingerprint AS file_fingerprint
        FROM files f
        JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
        WHERE f.file_fingerprint IN (
          SELECT ftr.file_fingerprint
          FROM file_tag_relations ftr
          JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
          WHERE tpa.ancestor_code IN (
            SELECT tag_code FROM tag_aliases WHERE locale = ? AND (${aliasLike})
            UNION
            SELECT code FROM file_tags_private WHERE (${privateLike})
          )
        )
        ${extraWhere}
        LIMIT ?
      `
      )
      .all(aliasLocale, ...patterns, ...patterns, ...queryParams, poolSize) as Array<{
      file_fingerprint: string
    }>
    return rows.map(r => r.file_fingerprint)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 标签 B-tree 联合路由失败，降级为纯 FTS 命中: ',
      msg
    )
    return []
  }
}

export interface VideoChunkTagMatchHit {
  fileFingerprint: string
  rank: number
  maxConfidence: number
  matchedChunk: NonNullable<VectorMatch['matchedChunk']>
  matchedChunks: NonNullable<VectorMatch['matchedChunks']>
}

const MAX_CHUNK_TAG_SLICES_PER_VIDEO = 12
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/

/**
 * Phase 1 纯本地 SQLite 视频切片标签检索（`file_chunk_tags` / Code-First v1.8.2）：
 * 通过列对齐 `UNION ALL` + `WHERE EXISTS` 半连接去重，分别从 `tag_aliases`（按当前语言反查受控码）
 * 与 `file_tags_private`（私有标签名）召回目标视频指纹及切片时间戳（`matchedChunk` / `matchedChunks`），
 * 彻底消除同码多别名 JOIN 笛卡尔膨胀，并用 `escapeLikeLiteral` + `ESCAPE '\'` 安全转义通配符。
 */
export function queryVideoChunkTagCandidates(
  db: Database.Database,
  keyword: string,
  whereClauses: string[],
  queryParams: any[],
  poolSize: number,
  resolvedAliasLocale?: string
): Map<string, VideoChunkTagMatchHit> {
  const result = new Map<string, VideoChunkTagMatchHit>()
  try {
    const trimmed = keyword.trim()
    if (!trimmed) return result

    const searchStopwords = getSearchStopwordsSet()
    const analyzed = analyzeSearchQuery(trimmed, { extraStopwords: searchStopwords })
    const rawTokens = [
      ...(analyzed.coreRecallTokens ?? []),
      ...(analyzed.highlightTokens ?? []),
      trimmed
    ]
    const safeTokens = Array.from(
      new Set(
        rawTokens
          .map(t => t.trim())
          .filter(t => (CJK_CHAR_RE.test(t) ? t.length >= 1 : t.length >= 2))
      )
    ).slice(0, 8)
    if (safeTokens.length === 0) return result

    let aliasLocale = resolvedAliasLocale || 'zh-CN'
    if (!resolvedAliasLocale) {
      try {
        aliasLocale = normalizeSupportedLocale(
          ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
        )
      } catch {
        aliasLocale = normalizeSupportedLocale('zh-CN')
      }
    }

    const exactCodes = new Set<string>()
    for (const token of safeTokens) {
      const code = CONTROLLED_CONCEPTS[token as keyof typeof CONTROLLED_CONCEPTS]
      if (code) exactCodes.add(code)
    }

    const patterns = safeTokens.map(token => `%${escapeLikeLiteral(token)}%`)
    const aliasLike = safeTokens.map(() => "ta.lemma LIKE ? ESCAPE '\\'").join(' OR ')
    const privateNameLike = safeTokens.map(() => "ftp.name LIKE ? ESCAPE '\\'").join(' OR ')
    const exactCodeList = Array.from(exactCodes)
    const exactCodeClause =
      exactCodeList.length > 0
        ? ` OR fct.tag_code IN (${exactCodeList.map(() => '?').join(',')})`
        : ''

    const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : ''
    const rowLimit = Math.max(poolSize * 4, 400)

    const rows = db
      .prepare(
        `
        SELECT
          matched.file_fingerprint AS file_fingerprint,
          matched.chunk_index AS chunk_index,
          matched.tag_code AS tag_code,
          matched.via_parent_code AS via_parent_code,
          matched.source AS source,
          matched.start_sec AS start_sec,
          matched.end_sec AS end_sec,
          matched.confidence AS confidence,
          COALESCE(fvc.rep_pts_sec, matched.start_sec) AS rep_pts_sec
        FROM (
          SELECT
            fct.file_fingerprint,
            fct.chunk_index,
            fct.tag_code,
            fct.via_parent_code,
            fct.source,
            fct.start_sec,
            fct.end_sec,
            fct.confidence
          FROM file_chunk_tags fct
          WHERE (
            EXISTS (
              SELECT 1 FROM tag_aliases ta
              WHERE ta.tag_code = fct.tag_code AND ta.locale = ? AND (${aliasLike})
            )${exactCodeClause}
          )
          UNION ALL
          SELECT
            fct.file_fingerprint,
            fct.chunk_index,
            fct.tag_code,
            fct.via_parent_code,
            fct.source,
            fct.start_sec,
            fct.end_sec,
            fct.confidence
          FROM file_chunk_tags fct
          WHERE EXISTS (
            SELECT 1 FROM file_tags_private ftp
            WHERE ftp.code = fct.tag_code AND (${privateNameLike})
          )
        ) matched
        JOIN workspace_files wf ON wf.file_fingerprint = matched.file_fingerprint
        -- @pitfall: 视觉切片清理与 LEFT JOIN 必须限定 source = 'visual'（外层子查询别名为 matched，严禁引用未定义别名 fct），decision_text 自然回退 matched.start_sec
        LEFT JOIN file_video_chunks fvc
          ON fvc.file_fingerprint = matched.file_fingerprint
         AND fvc.chunk_index = matched.chunk_index
         AND matched.source = 'visual'
        WHERE 1=1
        ${extraWhere}
        ORDER BY matched.confidence DESC, matched.start_sec ASC
        LIMIT ?
      `
      )
      .all(
        aliasLocale,
        ...patterns,
        ...exactCodeList,
        ...patterns,
        ...queryParams,
        rowLimit
      ) as Array<{
      file_fingerprint: string
      chunk_index: number
      tag_code: string
      via_parent_code: string
      source: string
      start_sec: number
      end_sec: number
      confidence: number
      rep_pts_sec: number
    }>

    if (rows.length === 0) return result

    // 按视频指纹聚合命中切片（键为 `${source}:${chunk_index}` 防止 visual 与 decision_text 跨源覆盖）
    const byFile = new Map<
      string,
      {
        maxConfidence: number
        chunks: Map<
          string,
          {
            chunkIndex: number
            startSec: number
            endSec: number
            repPtsSec: number
            seekSec: number
            similarity: number
          }
        >
      }
    >()

    for (const r of rows) {
      if (!r.file_fingerprint) continue
      const startSec = Number(r.start_sec) || 0
      const endSec = Math.max(startSec, Number(r.end_sec) || startSec)
      const rawRep = Number.isFinite(Number(r.rep_pts_sec)) ? Number(r.rep_pts_sec) : startSec
      const repPtsSec = Math.min(endSec, Math.max(startSec, rawRep))
      const duration = endSec - startSec
      const targetSeek = duration <= 5.0 ? startSec : Math.max(startSec, repPtsSec - 1.5)
      const seekSec = Math.min(endSec, targetSeek)
      const similarity = Math.max(0, Math.min(1, Number(r.confidence) || 0))

      let entry = byFile.get(r.file_fingerprint)
      if (!entry) {
        entry = { maxConfidence: similarity, chunks: new Map() }
        byFile.set(r.file_fingerprint, entry)
      }
      if (similarity > entry.maxConfidence) {
        entry.maxConfidence = similarity
      }
      // @pitfall: 聚合 Map 键必须包含 source 与 chunk_index，防止跨源互相覆盖
      const chunkKey = `${r.source}:${r.chunk_index}`
      const prevChunk = entry.chunks.get(chunkKey)
      if (!prevChunk || similarity > prevChunk.similarity) {
        entry.chunks.set(chunkKey, {
          chunkIndex: r.chunk_index,
          startSec,
          endSec,
          repPtsSec,
          seekSec,
          similarity
        })
      }
    }

    const sortedFiles = Array.from(byFile.entries())
      .sort(
        (a, b) =>
          b[1].maxConfidence - a[1].maxConfidence ||
          b[1].chunks.size - a[1].chunks.size ||
          a[0].localeCompare(b[0])
      )
      .slice(0, poolSize)

    sortedFiles.forEach(([fp, entry], idx) => {
      const allChunks = Array.from(entry.chunks.values())
      // 最多保留 MAX_CHUNK_TAG_SLICES_PER_VIDEO 个切片：优先高置信度，再按时间升序展示
      const topChunks = [...allChunks]
        .sort((a, b) => b.similarity - a.similarity || a.startSec - b.startSec)
        .slice(0, MAX_CHUNK_TAG_SLICES_PER_VIDEO)
      const bestChunk = topChunks[0]
      const orderedChunks = [...topChunks].sort(
        (a, b) => a.startSec - b.startSec || a.chunkIndex - b.chunkIndex
      )

      result.set(fp, {
        fileFingerprint: fp,
        rank: idx + 1,
        maxConfidence: entry.maxConfidence,
        matchedChunk: bestChunk,
        matchedChunks: orderedChunks
      })
    })

    return result
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    // 兼容极简单测库未建 file_chunk_tags / file_video_chunks / tag_aliases 表的情况，静默降级不阻断主检索
    if (!msg.includes('no such table')) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[HybridSearchArbiter] Phase 1 视频切片标签召回异常降级:',
        msg
      )
    }
    return result
  }
}

/**
 * 热字段 + 标签多词 AND 精确交集召回：
 * - 每个词元均须命中 smart_name / description / wf.name / 标签之一；
 * - 排序优先级：0 = 整串连续命中 smart_name/wf.name，1 = 全词元命中 smart_name/wf.name（如「白色走廊」命中「白色几何走廊」），2 = 其余（描述/标签组合命中）。
 */
function queryHotFieldAndTagAndCandidates(
  db: Database.Database,
  safeTokens: string[],
  trimmedKeyword: string,
  extraWhere: string,
  queryParams: unknown[],
  aliasLocale: string,
  limit: number
): Array<{ file_fingerprint: string }> {
  if (safeTokens.length === 0 || limit <= 0) return []
  const likeConditions: string[] = []
  const likeParams: unknown[] = []
  const allTokensInNameConditions: string[] = []
  const allTokensInNameParams: unknown[] = []
  for (const token of safeTokens) {
    const p = `%${token.replace(/([%_\\])/g, '\\$1')}%`
    likeConditions.push(`(
      f.smart_name LIKE ? ESCAPE '\\'
      OR f.description LIKE ? ESCAPE '\\'
      OR wf.name LIKE ? ESCAPE '\\'
      OR f.file_fingerprint IN (
        SELECT ftr.file_fingerprint
        FROM file_tag_relations ftr
        JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
        WHERE tpa.ancestor_code IN (
          SELECT tag_code FROM tag_aliases WHERE locale = ? AND lemma LIKE ? ESCAPE '\\'
          UNION
          SELECT code FROM file_tags_private WHERE name LIKE ? ESCAPE '\\'
        )
      )
    )`)
    // 占位符：3 个热字段 LIKE → locale → alias LIKE → 私有标签 LIKE
    likeParams.push(p, p, p, aliasLocale, p, p)
    allTokensInNameConditions.push(
      `(f.smart_name LIKE ? ESCAPE '\\' OR wf.name LIKE ? ESCAPE '\\')`
    )
    allTokensInNameParams.push(p, p)
  }
  const allInNameClause =
    safeTokens.length >= 2 ? `WHEN ${allTokensInNameConditions.join(' AND ')} THEN 1` : ''
  const sql = `
    SELECT f.file_fingerprint AS file_fingerprint
    FROM files f
    JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
    WHERE ${likeConditions.join(' AND ')}
      ${extraWhere}
    GROUP BY f.file_fingerprint
    ORDER BY
      MIN(CASE
        WHEN f.smart_name LIKE ? ESCAPE '\\' THEN 0
        WHEN wf.name LIKE ? ESCAPE '\\' THEN 0
        ${allInNameClause}
        ELSE 2
      END) ASC,
      MAX(wf.id) DESC
    LIMIT ?
  `
  const exactNameParam = `%${trimmedKeyword.replace(/([%_\\])/g, '\\$1')}%`
  const orderParams =
    safeTokens.length >= 2
      ? [exactNameParam, exactNameParam, ...allTokensInNameParams]
      : [exactNameParam, exactNameParam]
  return db.prepare(sql).all(...likeParams, ...queryParams, ...orderParams, limit) as Array<{
    file_fingerprint: string
  }>
}

/**
 * FTS5 快速字面候选（按 bm25 权重升序 = 相关度降序），包含短词/多词智能 LIKE 安全降级召回，返回 null 表示该路失败。
 *
 * 原生 FTS5 字面路（files_meta_fts 热元数据 / files_body_fts 冷正文，各自归一化后按层权融合）。
 *
 * 正排索引架构下不再接收拼音展开词——纯字母/拼音查询由 queryPinyinCandidates
 * （files_pinyin_fts 第 6 路）承载，本路只处理原生字面检索（设计文档 §5.1 闸 1）。
 */
export function queryFtsCandidates(
  host: HybridSearchHost,
  keyword: string,
  whereClauses: string[],
  queryParams: any[],
  poolSize: number,
  shortHanWorkspaceId?: number,
  enablePinyin = true
): string[] | null {
  try {
    const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : ''

    const trimmed = (keyword || '').trim()
    if (!trimmed) return []

    let rows: Array<{ file_fingerprint: string }> = []
    const tokens = trimmed.split(/\s+/).filter(Boolean)
    const hasLongToken = tokens.some(t => t.length >= 3)

    // 1. 若存在 >=3 字符的有效 token，优先尝试 FTS5 trigram MATCH
    if (hasLongToken) {
      try {
        // SQLite FTS5 trigram 双引号短语内仅需转义双引号，严禁将 ()/-/* 等文件名常见符号替换为空格，
        // 否则 "(8).mp4" 会被破坏为 "8 .mp4" 导致 files_meta_fts 零命中。
        const hasNonQuoteContent = trimmed.replace(/["\s]+/g, '').length > 0
        const safeQuery =
          trimmed.length >= 3 && hasNonQuoteContent
            ? formatExactPhraseQuery(trimmed)
            : sanitizeFtsQuery(trimmed)
        if (safeQuery) {
          // Issue 03 Step 3：分层归一（热元数据 1.0 / 拼音 0.85 [仅中文语言] / 长正文 0.6），
          // 每路先 1/(1+|bm25|) 归一再乘层权，按 files.id 去重取最高分；禁止跨表裸比 bm25。
          const pinyinUnionSql = enablePinyin
            ? `
                UNION ALL
                SELECT rowid, ${FTS_LAYER_WEIGHTS.pinyin} / (1 + ABS(bm25(files_pinyin_fts, ${FILES_PINYIN_FTS_BM25_WEIGHTS.join(', ')})))
                FROM files_pinyin_fts WHERE files_pinyin_fts MATCH ?`
            : ''
          const matchParams = enablePinyin
            ? [safeQuery, safeQuery, safeQuery]
            : [safeQuery, safeQuery]
          rows = host.db
            .prepare(
              `
              WITH fts_hits(rid, score) AS (
                SELECT rowid, 1.0 / (1 + ABS(bm25(files_meta_fts, ${FILES_META_FTS_BM25_WEIGHTS.join(', ')})))
                FROM files_meta_fts WHERE files_meta_fts MATCH ?${pinyinUnionSql}
                UNION ALL
                SELECT rowid, ${FTS_LAYER_WEIGHTS.body} / (1 + ABS(bm25(files_body_fts, ${FILES_BODY_FTS_BM25_WEIGHTS.join(', ')})))
                FROM files_body_fts WHERE files_body_fts MATCH ?
              )
              SELECT f.file_fingerprint AS file_fingerprint
              FROM fts_hits h
              JOIN files f ON f.id = h.rid
              JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
              WHERE 1 = 1 ${extraWhere}
              GROUP BY f.file_fingerprint
              ORDER BY MAX(h.score) DESC
              LIMIT ?
            `
            )
            .all(...matchParams, ...queryParams, poolSize) as Array<{
            file_fingerprint: string
          }>
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearchArbiter] 冷热三路 FTS MATCH 异常，降级进入热字段 LIKE 召回: ',
          msg
        )
      }
    }

    // 2. 统一通过 SearchQueryAnalyzer 清洗停用词、溢出单字并叠加工作区高频词快照抑制
    // 索引首列约束：tag_aliases 主键以 locale 打头，缺 locale 会退化为全语言扫；仅读取一次透传给下游
    let aliasLocale = 'zh-CN'
    try {
      aliasLocale = normalizeSupportedLocale(
        ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
      )
    } catch (error) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[HybridSearch] 读取 DEFAULT_LANGUAGE 失败，回退 zh-CN:',
        error
      )
      aliasLocale = normalizeSupportedLocale('zh-CN')
    }

    const highFreqTerms = getWorkspaceHighFreqTerms(host.db, shortHanWorkspaceId, aliasLocale)
    const analyzed = analyzeSearchQuery(trimmed, {
      extraStopwords: getSearchStopwordsSet(),
      highFreqTerms
    })
    const combinedTokens = analyzed.coreRecallTokens

    // 1.2 多词非连续精确交集路（Phase 1 首屏优先）：
    // 当查询拆出 >=2 个有效词元（如「白色走廊」→「白色」「走廊」），FTS5 整串短语 MATCH 无法命中
    // 间隔插入修饰词的智能名/描述（如「[图片]3D渲染_白色几何走廊.webp」）；若直接进入下方 OR 标签路由，
    // 大量仅含单词元（「白色」）的标签命中会占满 rows 并跳过 AND 降级，导致全词元命中无法在 Phase 1 首屏上屏。
    // 因此在 FTS5 整串短语命中之后、单词元 OR 标签路由之前先执行多词 AND 热字段+标签交集查询，
    // 按全词元名匹配优先去重并入 rows，确保排在单词元 OR 标签命中之前。
    const multiTokenAndTokens = analyzed.recallTokens.slice(0, 8)
    let multiTokenAndAttempted = false
    if (multiTokenAndTokens.length >= 2 && rows.length < poolSize) {
      multiTokenAndAttempted = true
      try {
        const andRows = queryHotFieldAndTagAndCandidates(
          host.db,
          multiTokenAndTokens,
          trimmed,
          extraWhere,
          queryParams,
          aliasLocale,
          poolSize
        )
        if (andRows.length > 0) {
          const seen = new Set(rows.map(r => r.file_fingerprint))
          for (const r of andRows) {
            if (!seen.has(r.file_fingerprint)) {
              rows.push(r)
              seen.add(r.file_fingerprint)
            }
          }
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearchArbiter] 多词 AND 热字段交集召回异常，继续后续路由: ',
          msg
        )
      }
    }

    // Issue 03 Step 3：标签名 B-tree 联合路由与 FTS 命中取并集。
    // 旧实现仅在 FTS 零命中时才进标签路由：若标签名恰好在某文件正文出现，
    // 真正挂载该标签却未出现该词的文件会永远召回不到。
    // Spec v1.4：全高频多词（isAllHighFreqMultiToken）必须跳过 OR 标签召回与双字倒排 IN 快道，直接落入 AND 多列 LIKE 交集。
    if (combinedTokens.length > 0 && !analyzed.isAllHighFreqMultiToken) {
      const tagHits = host.queryTagBTreeCandidates(
        combinedTokens,
        extraWhere,
        queryParams,
        poolSize,
        aliasLocale
      )
      if (tagHits.length > 0) {
        const seen = new Set(rows.map(r => r.file_fingerprint))
        for (const fp of tagHits) {
          if (!seen.has(fp)) {
            rows.push({ file_fingerprint: fp })
            seen.add(fp)
          }
        }
      }
    }

    // 1.5 中文双字受控概念倒排点查快道 (Ticket 09 / Spec §4.8)：
    // FTS5 trigram 物理上无法为 2 字符建索引，"合同/发票/图片/视频"等高频双字词在此前
    // 会直接落入 9 列 LIKE 全表扫描（大库 80~150ms）。快道三阶段点查 <3ms：
    // 受控概念内存字典 → file_tags_private 映射 → idx_file_tag_relations_tag 物理倒排（带 workspace_id 隔离）。
    // 命中 >= SHORT_HAN_INVERTED_MIN_HITS 直接采用（高置信度召回）；不足阈值无缝并入 LIKE 降级（低频不漏召回）。
    let invertedHeadHits: string[] = []
    if (
      rows.length === 0 &&
      shortHanWorkspaceId !== undefined &&
      !analyzed.isAllHighFreqMultiToken
    ) {
      const shortHanTokens = combinedTokens.filter(t => SHORT_HAN_TOKEN_PATTERN.test(t))
      if (shortHanTokens.length > 0) {
        const invertedHits = host.queryShortHanInvertedIndexCandidates(
          shortHanTokens,
          shortHanWorkspaceId,
          poolSize
        )
        if (invertedHits && invertedHits.length >= SHORT_HAN_INVERTED_MIN_HITS) {
          return invertedHits
        }
        if (invertedHits && invertedHits.length > 0) {
          invertedHeadHits = invertedHits
        }
      }
    }

    if (rows.length === 0 && combinedTokens.length > 0) {
      // Issue 03 Step 3：取消 9 列 FTS %LIKE% 全表扫与 BLOB 解压，仅走热字段 + 标签 B-tree 联合路由。
      // < 3 字符短词同样使用本快道（物理 trigram 无法索引短词）。
      const safeTokens = combinedTokens.slice(0, 8)
      const sameAsMultiTokenAnd =
        multiTokenAndAttempted &&
        safeTokens.length === multiTokenAndTokens.length &&
        safeTokens.every((t, idx) => t === multiTokenAndTokens[idx])
      if (!sameAsMultiTokenAnd) {
        rows = queryHotFieldAndTagAndCandidates(
          host.db,
          safeTokens,
          trimmed,
          extraWhere,
          queryParams,
          aliasLocale,
          poolSize
        )
      }
    }

    // 双字短词低频点查结果并入 LIKE 召回头部（保序去重，点查命中优先，绝不漏召回）
    if (invertedHeadHits.length > 0) {
      const seen = new Set(invertedHeadHits)
      for (const row of rows) {
        if (!seen.has(row.file_fingerprint)) {
          invertedHeadHits.push(row.file_fingerprint)
          seen.add(row.file_fingerprint)
        }
      }
      return invertedHeadHits.slice(0, poolSize)
    }

    return rows.map(r => r.file_fingerprint).slice(0, poolSize)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(LogCategory.VIRTUAL_DIRECTORY, '[HybridSearchArbiter] FTS5 检索失败，降级: ', msg)
    return null
  }
}

function buildStage3Snippet(text: string, maxChars = 120): string | undefined {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`
}

/**
 * Phase 1 本地 SQLite Stage 3 分段结构化索引召回（Spec v1.7.2 §2.3.2）：
 * - 按 Unicode 码点将空白分词后的 token 分为长词（>=3）与短词（1~2）；
 * - 存在长词时走 `video_av_segment_fts MATCH` + 同层 `JOIN video_av_segment_index` 下推
 *   `workspace_id`、目录/标签过滤与短词 `LIKE ... ESCAPE '\'` 后 `ORDER BY bm25(...) ASC LIMIT 100`；
 * - 仅短词时走 `video_av_segment_index` 前置过滤 + 多短词 `AND` `LIKE ... ESCAPE '\'` 后 `LIMIT 200`；
 * - 应用层使用原始未转义 token（ASCII 大小写折叠）判定列归属（`summary` / `speech` / `both`），
 *   同段双命中合并为单锚点（`stage3Kind: 'both'`, `source: 'stage3_speech'`，snippet 优先语音）。
 */
export function queryStage3SegmentCandidates(
  db: Database.Database,
  workspaceId: number,
  keyword: string,
  whereClauses: string[],
  queryParams: unknown[]
): Map<string, Stage3SegmentMatchHit> {
  const result = new Map<string, Stage3SegmentMatchHit>()
  const normalized = normalizeStage3SearchQuery(keyword)
  if (normalized.rawTokens.length === 0) return result

  try {
    const tableCheck = db
      .prepare(
        `SELECT COUNT(*) AS c FROM sqlite_master
         WHERE type = 'table' AND name IN ('video_av_segment_index', 'video_av_segment_fts')`
      )
      .get() as { c?: number } | undefined
    if ((tableCheck?.c ?? 0) < 2) {
      return result
    }

    const wsKey = String(workspaceId)
    const shortClauses: string[] = []
    const shortParams: string[] = []
    for (const pattern of normalized.shortLikePatterns) {
      shortClauses.push(`AND (s.summary LIKE ? ESCAPE '\\' OR s.speech_text LIKE ? ESCAPE '\\')`)
      shortParams.push(pattern, pattern)
    }

    const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : ''
    const scopeClause =
      whereClauses.length > 0
        ? `AND s.file_fingerprint IN (
             SELECT f.file_fingerprint
             FROM files f
             JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
             WHERE 1=1 ${extraWhere}
           )`
        : ''
    const scopeParams = whereClauses.length > 0 ? queryParams : []

    interface RawSegmentRow {
      file_fingerprint: string
      seg_index: number
      start_sec: number
      end_sec: number
      summary: string
      speech_text: string
    }

    let rows: RawSegmentRow[]
    if (normalized.ftsMatchExpr) {
      const sql = `
        SELECT
          s.file_fingerprint,
          s.seg_index,
          s.start_sec,
          s.end_sec,
          s.summary,
          s.speech_text
        FROM video_av_segment_fts
        JOIN video_av_segment_index s ON s.id = video_av_segment_fts.rowid
        WHERE video_av_segment_fts MATCH ?
          AND s.workspace_id = ?
          ${shortClauses.join('\n          ')}
          ${scopeClause}
        ORDER BY bm25(video_av_segment_fts) ASC
        LIMIT 100
      `
      rows = db
        .prepare(sql)
        .all(normalized.ftsMatchExpr, wsKey, ...shortParams, ...scopeParams) as RawSegmentRow[]
    } else {
      const sql = `
        SELECT
          s.file_fingerprint,
          s.seg_index,
          s.start_sec,
          s.end_sec,
          s.summary,
          s.speech_text
        FROM video_av_segment_index s
        WHERE s.workspace_id = ?
          ${shortClauses.join('\n          ')}
          ${scopeClause}
        ORDER BY s.start_sec ASC
        LIMIT 200
      `
      rows = db.prepare(sql).all(wsKey, ...shortParams, ...scopeParams) as RawSegmentRow[]
    }

    let nextRank = 1
    const grouped = new Map<
      string,
      {
        rank: number
        chunks: MatchedChunkItem[]
        primaryChunk: MatchedChunkItem
        primaryKind: 'summary' | 'speech' | 'both'
      }
    >()

    for (const row of rows) {
      const kind = classifyStage3ColumnMatch(
        row.summary ?? '',
        row.speech_text ?? '',
        normalized.rawTokens
      )
      if (!kind) continue

      const source: MatchedChunkItem['source'] =
        kind === 'summary' ? 'stage3_summary' : 'stage3_speech'
      const snippet =
        kind === 'summary'
          ? buildStage3Snippet(row.summary ?? '')
          : buildStage3Snippet(row.speech_text || row.summary || '')

      const chunk: MatchedChunkItem = {
        chunkIndex: row.seg_index,
        startSec: row.start_sec,
        endSec: row.end_sec,
        seekSec: row.start_sec,
        source,
        stage3Kind: kind,
        ...(snippet ? { snippet } : {})
      }

      const existing = grouped.get(row.file_fingerprint)
      if (!existing) {
        grouped.set(row.file_fingerprint, {
          rank: nextRank++,
          chunks: [chunk],
          primaryChunk: chunk,
          primaryKind: kind
        })
      } else if (existing.chunks.length < 12) {
        existing.chunks.push(chunk)
      }
    }

    for (const [fp, entry] of grouped) {
      const sortedChunks = [...entry.chunks].sort(
        (a, b) => a.startSec - b.startSec || a.chunkIndex - b.chunkIndex
      )
      result.set(fp, {
        rank: entry.rank,
        matchedChunk: entry.primaryChunk,
        matchedChunks: sortedChunks,
        stage3TextMatch: {
          kind: entry.primaryKind,
          startSec: entry.primaryChunk.startSec,
          endSec: entry.primaryChunk.endSec,
          ...(entry.primaryChunk.snippet ? { snippet: entry.primaryChunk.snippet } : {})
        }
      })
    }
  } catch (err: unknown) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[HybridSearchArbiter] Phase 1 Stage 3 分段 FTS 检索异常降级: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  return result
}
