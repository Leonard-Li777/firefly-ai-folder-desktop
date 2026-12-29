/**
 * 混合检索融合排序与结果组装模块（Ranking & Assembly）
 * apps/desktop/src/electron/runtime-services/filesystem/virtual-directory-service/hybrid-ranking-and-assembly.ts
 *
 * 自 HybridSearchArbiter.ts 物理拆出：
 * - 加权 RRF 排序候选构建（buildRankedCandidates）
 * - 真实目录 FS 未分析命中去重组装（buildUnanalyzedHits）
 * - 真实目录 FS 快速文件名检索（queryFastFs）
 * - 基础过滤条件交集筛选（filterMembersFromBase）
 * - 文件名映射批量加载（queryNameMap）
 *
 * 核心不变量：保持 exactMinScore 分页前精确过滤、未就绪 searchFastFs 0ms 降级 FTS5 不累计熔断。
 */

import type Database from 'better-sqlite3'
import {
  LogCategory,
  logger,
  normalizeForCache,
  analyzeSearchQuery,
  getSearchStopwordsSet
} from '@firefly/shared'
import { omniClient, type OmniSearchFsItem } from '../../../services/omni-client'
import { omniService } from '../../system/omni-service'
import {
  HYBRID_SEARCH_RRF_K,
  HYBRID_SEARCH_WEIGHTS,
  MIN_GENERIC_VECTOR_SCORE,
  MIN_CLIP_VECTOR_SCORE,
  type ResolvedSearchThresholds,
  HYBRID_SEARCH_WEIGHTS_WITH_PINYIN
} from './hybrid-search-constants'
import { weightedRrfScore, computeNameBoost, computeRealFilenameMatchScore } from './fusion'
import type {
  HybridRankedCandidate,
  HybridSearchHost,
  HybridUnanalyzedHit,
  MatchedChunkItem,
  NameMapEntry,
  PinyinVerifyHit,
  SearchProvenance,
  Stage3SegmentMatchHit,
  VectorMatch
} from './hybrid-search-host'
import type { VideoChunkTagMatchHit } from './hybrid-candidates-lexical'
import type { VecRankEntry } from './wemm-search-integration'

export interface BuildRankedCandidatesOptions {
  keyword: string
  ftsRankMap: Map<string, number>
  exactRankMap: Map<string, number>
  vecRankMap: Map<string, VecRankEntry>
  /** 工单 12：CLIP 文本第 5 路候选（fingerprint → rank/score） */
  clipRankMap?: Map<string, { rank: number; score: number }>
  /** 拼音正排索引第 6 路候选（fingerprint → bm25 排名） */
  pinyinRankMap?: Map<string, number>
  /** 拼音路校验回填结果（fingerprint → 音节边界对齐的中文命中词），供高亮与回显 */
  pinyinVerifyMap?: Map<string, PinyinVerifyHit>
  /** Phase 1 本地 SQLite 视频切片标签命中（`file_chunk_tags`），携带命中切片时间戳 */
  chunkTagMap?: Map<string, VideoChunkTagMatchHit>
  /** Phase 1 本地 SQLite Stage 3 分段结构化索引命中（`video_av_segment_index`/`video_av_segment_fts`） */
  stage3SegmentMap?: Map<string, Stage3SegmentMatchHit>
  /** Phase 1 真实文件名直达召回（workspace_files.name 精确/前缀/子串命中） */
  realNameRankMap?: Map<string, number>
  /** 是否允许激活汉字拼音文件名打分（仅中文语言启用） */
  enablePinyin?: boolean
  existingNameMap?: Map<string, NameMapEntry>
  /** 本轮检索解析后的多通道联动门限（省略时回退默认标定常量） */
  thresholds?: ResolvedSearchThresholds
}

/**
 * 内部构建加权 RRF 排序候选
 */
export function buildRankedCandidates(
  host: HybridSearchHost,
  opts: BuildRankedCandidatesOptions
): {
  candidates: HybridRankedCandidate[]
  nameMap: Map<string, NameMapEntry>
} {
  const {
    keyword,
    ftsRankMap,
    exactRankMap,
    vecRankMap,
    clipRankMap,
    pinyinRankMap,
    pinyinVerifyMap,
    chunkTagMap,
    stage3SegmentMap,
    realNameRankMap,
    existingNameMap,
    thresholds
  } = opts
  const effectiveGenericThreshold = thresholds?.genericVector ?? MIN_GENERIC_VECTOR_SCORE
  const effectiveClipThreshold = thresholds?.clipVector ?? MIN_CLIP_VECTOR_SCORE
  const fpSet = new Set<string>()
  for (const fp of ftsRankMap.keys()) fpSet.add(fp)
  for (const fp of vecRankMap.keys()) fpSet.add(fp)
  for (const fp of exactRankMap.keys()) fpSet.add(fp)
  // 真实文件名直达召回：确保精确/子串命中物理文件名的文件必入候选池与 nameMap
  if (realNameRankMap) for (const fp of realNameRankMap.keys()) fpSet.add(fp)
  // 工单 12：CLIP 命中的指纹必须并入 fpSet，否则 nameMap 不会为它们补全名称
  if (clipRankMap) for (const fp of clipRankMap.keys()) fpSet.add(fp)
  // 拼音第 6 路同理：不回填 nameMap 会导致 Phase 1 回调缺名称
  if (pinyinRankMap) for (const fp of pinyinRankMap.keys()) fpSet.add(fp)
  // Phase 1 视频切片标签路：确保命中视频进入候选池与 nameMap
  if (chunkTagMap) for (const fp of chunkTagMap.keys()) fpSet.add(fp)
  // Phase 1 Stage 3 分段结构化索引路：确保命中视频进入候选池与 nameMap（与 Stage 1 ASR 按文件去重）
  if (stage3SegmentMap) for (const fp of stage3SegmentMap.keys()) fpSet.add(fp)

  let nameMap: Map<string, NameMapEntry>
  if (existingNameMap) {
    nameMap = new Map(existingNameMap)
    const missingFps = Array.from(fpSet).filter(fp => !nameMap.has(fp))
    if (missingFps.length > 0) {
      const deltaMap = host.queryNameMap(missingFps)
      for (const [k, v] of deltaMap) nameMap.set(k, v)
    }
  } else {
    nameMap = host.queryNameMap(Array.from(fpSet))
  }

  // Spec v1.4 §3.2：高频词仅禁止单独 OR 召回，仍参与文件名精排加分，故此处有意不传 highFreqTerms
  const analyzedForNameBoost = analyzeSearchQuery(keyword, {
    extraStopwords: getSearchStopwordsSet()
  })
  const candidates: HybridRankedCandidate[] = []
  for (const fp of fpSet) {
    const ftsRank = ftsRankMap.get(fp)
    const vec = vecRankMap.get(fp)
    const exactRank = exactRankMap.get(fp)
    const clip = clipRankMap?.get(fp)
    const chunkTagHit = chunkTagMap?.get(fp)
    const stage3Hit = stage3SegmentMap?.get(fp)
    // 同文件同时命中 Stage 1 ASR (ftsRankMap) 与 Stage 3 分段 (stage3SegmentMap) 时按文件去重取最优排名
    const ftsRankCandidates = [ftsRank, chunkTagHit?.rank, stage3Hit?.rank].filter(
      (r): r is number => r !== undefined
    )
    const effectiveFtsRank =
      ftsRankCandidates.length > 0 ? Math.min(...ftsRankCandidates) : undefined
    // §5.3-4：未通过音节边界校验的候选（跨音节假阳性 / 超出 Top-30 回填限额）不得加权、不计 literal——
    // 假阳性在索引侧必然被 trigram 召回，但校验层按音节边界硬约束判负时其拼音贡献必须剥离
    const pinyinRank = pinyinVerifyMap?.get(fp) ? pinyinRankMap?.get(fp) : undefined
    const nameEntry = nameMap.get(fp)
    const { name, smartName } = nameEntry ?? {}
    const physicalNames =
      nameEntry?.allNames && nameEntry.allNames.length > 0 ? nameEntry.allNames : name ? [name] : []
    let realNameBoost = 0
    let bestPhysicalName = name
    for (const physName of physicalNames) {
      const score = computeRealFilenameMatchScore(physName, keyword)
      if (score > realNameBoost) {
        realNameBoost = score
        bestPhysicalName = physName
      }
    }
    const nameBoost = computeNameBoost(bestPhysicalName, smartName, keyword, analyzedForNameBoost, {
      enablePinyin: opts.enablePinyin
    })
    // 防倒挂公理 B-H2：拼音回填词（如「科幻小说」经 fzf 拼音首字母匹配「khxs」）会给
    // smart_name 路径产生 ~0.95 的 nameBoost，正好 ≥ 0.85 从而绕过下方 isExpandedNonLiteral
    // 闸口（闸口看的是 nameBoost < 0.85），导致拼音候选拿无阻尼高分反超物理原词。
    // 物理原词命中（如 khxs.txt）是 authoritative 全串包含；拼音回填是派生（derived）。
    // 因此闸口改用只对物理 name 计算的 physicsNameBoost——smart_name 承载的拼音回填不再
    // 把候选抬过闸口，物理原词在任何通道叠加下稳居首位。
    const physicsNameBoost = computeNameBoost(
      bestPhysicalName,
      undefined,
      keyword,
      analyzedForNameBoost,
      { enablePinyin: opts.enablePinyin }
    )

    // 防倒挂公理：若由拼音路实际有效召回（通过音节边界校验），但文件物理名称并未匹配原词（physicsNameBoost < 0.85），
    // 1. 对其向量与 FTS 贡献同步施加安全阻尼 alpha_expand = 0.50；
    // 2. 施加数学天花板 maxScoreCap = (HYBRID_SEARCH_WEIGHTS.name * 0.82) / (HYBRID_SEARCH_RRF_K + 1)，
    //    确保原词物理文件名命中（如 khxs.txt，nameBoost >= 0.85）在任何通道叠加下总分绝对第一。
    // 闸条件以「通过音节边界校验的拼音命中」为准：未过校验或未执行校验时一律不触发阻尼与封顶，
    // 与 HybridSearchArbiter.pinyinHit 保持严格一致，保障英文查询语义检索完全不受影响。
    const isExpandedNonLiteral = (pinyinVerifyMap?.size ?? 0) > 0 && physicsNameBoost < 0.85
    const vectorDamping = isExpandedNonLiteral ? 0.5 : 1.0
    const ftsDamping = isExpandedNonLiteral ? 0.5 : 1.0
    const maxScoreCap = isExpandedNonLiteral
      ? (HYBRID_SEARCH_WEIGHTS.name * 0.82) / (HYBRID_SEARCH_RRF_K + 1)
      : undefined

    // 拼音路命中是字面等价命中（索引侧拼音串即原文拼音），计入 literal 依据，
    // 避免纯拼音召回的候选被「纯向量假阳性」门限误杀
    const hasLiteral =
      exactRank !== undefined ||
      ftsRank !== undefined ||
      chunkTagHit !== undefined ||
      stage3Hit !== undefined ||
      pinyinRank !== undefined ||
      realNameBoost > 0 ||
      nameBoost >= 0.85
    // 工单 12：CLIP 命中只有达到准入分才算「有语义依据」，否则等同未命中，
    // 避免引擎端阈值被绕过（desktop 侧不做后过滤，只做准入判定）
    const hasClip = clip !== undefined && clip.score >= effectiveClipThreshold
    // 纯向量假阳性过滤：如果一个文件完全没有字面匹配（无 FTS、无 exact、无文件名命中）、
    // 无 CLIP 准入命中，且无有效时序切片命中，向量得分又低于 effectiveGenericThreshold，
    // 坚决不参与排序，防止假阳性污染
    if (!hasLiteral && !hasClip && (!vec?.matchedChunks || vec.matchedChunks.length === 0)) {
      if (!vec?.score || vec.score < effectiveGenericThreshold) {
        continue
      }
    }

    // 合并 Phase 1 Stage 3 分段命中、视频切片标签命中与 Phase 2 向量切片命中：
    // 同文件双来源去重时完整保留 Stage 3 精确时间轴锚点、source、stage3Kind 与 snippet
    let mergedMatchedChunks: MatchedChunkItem[] | undefined = vec?.matchedChunks
    const lexicalChunks: MatchedChunkItem[] = []
    if (stage3Hit?.matchedChunks && stage3Hit.matchedChunks.length > 0) {
      lexicalChunks.push(...stage3Hit.matchedChunks)
    }
    if (chunkTagHit?.matchedChunks && chunkTagHit.matchedChunks.length > 0) {
      for (const ct of chunkTagHit.matchedChunks) {
        lexicalChunks.push({ ...ct, source: ct.source ?? 'chunk_tag' })
      }
    }
    if (lexicalChunks.length > 0) {
      // 跨来源切片去重：
      // 1. 全来源共享时间轴：按 Math.round(startSec) 去重，保留高优先级来源（stage3 > chunk_tag > vec）；
      // 2. 同属 file_video_chunks 编号空间（chunk_tag / gemma / 未标 source 的 vec）额外按合法非负 chunkIndex 去重，
      //    同时避免与 stage3（seg_index）或 wemm_av（20s chunkIdx）的异构编号空间发生误撞。
      const isVideoChunkIndexSpace = (source?: MatchedChunkItem['source']): boolean => {
        if (source === undefined) return true
        switch (source) {
          case 'gemma':
          case 'chunk_tag':
            return true
          case 'wemm_av':
          case 'stage3_summary':
          case 'stage3_speech':
            return false
          default: {
            const _exhaustive: never = source
            return _exhaustive
          }
        }
      }
      const seenStartSecs = new Set<number>()
      const seenVideoChunkIndices = new Set<number>()
      const seenFallbackKeys = new Set<string>()
      const combined: MatchedChunkItem[] = []
      const pushUnique = (item: MatchedChunkItem): void => {
        const startSecKey = Number.isFinite(item.startSec) ? Math.round(item.startSec) : undefined
        const inVideoChunkSpace = isVideoChunkIndexSpace(item.source)
        const chunkIndexKey =
          inVideoChunkSpace && Number.isFinite(item.chunkIndex) && item.chunkIndex >= 0
            ? item.chunkIndex
            : undefined
        const fallbackKey =
          startSecKey === undefined && chunkIndexKey === undefined
            ? `${item.source ?? 'unknown'}:${item.chunkIndex}`
            : undefined

        const dupByStart = startSecKey !== undefined && seenStartSecs.has(startSecKey)
        const dupByChunkIdx =
          chunkIndexKey !== undefined && seenVideoChunkIndices.has(chunkIndexKey)
        const dupByFallback = fallbackKey !== undefined && seenFallbackKeys.has(fallbackKey)
        if (dupByStart || dupByChunkIdx || dupByFallback) {
          // 传递登记：若 chunk_tag 因同时间轴被 stage3 吸收，仍登记其 chunkIndex，
          // 防止后续同 chunkIndex 但 startSec 存在小数四舍五入偏差的 gemma 切片漏网
          if (chunkIndexKey !== undefined) {
            seenVideoChunkIndices.add(chunkIndexKey)
          }
          return
        }
        if (startSecKey !== undefined) {
          seenStartSecs.add(startSecKey)
        }
        if (chunkIndexKey !== undefined) {
          seenVideoChunkIndices.add(chunkIndexKey)
        }
        if (fallbackKey !== undefined) {
          seenFallbackKeys.add(fallbackKey)
        }
        combined.push(item)
      }
      for (const lc of lexicalChunks) {
        pushUnique(lc)
      }
      for (const vc of vec?.matchedChunks ?? []) {
        pushUnique(vc)
      }
      mergedMatchedChunks = combined
        .slice(0, 12)
        .sort((a, b) => a.startSec - b.startSec || a.chunkIndex - b.chunkIndex)
    }
    const mergedMatchedChunk: MatchedChunkItem | undefined =
      stage3Hit?.matchedChunk ??
      (chunkTagHit?.matchedChunk
        ? { ...chunkTagHit.matchedChunk, source: chunkTagHit.matchedChunk.source ?? 'chunk_tag' }
        : undefined) ??
      vec?.matchedChunk

    let searchProvenance: SearchProvenance | undefined = vec?.searchProvenance
      ? { ...vec.searchProvenance }
      : undefined
    if (stage3Hit?.stage3TextMatch) {
      searchProvenance = {
        ...searchProvenance,
        stage3TextMatch: stage3Hit.stage3TextMatch
      }
    }

    candidates.push({
      fileFingerprint: fp,
      ftsRank: effectiveFtsRank,
      vecRank: vec?.rank,
      exactRank,
      vecScore: vec?.score,
      // 工单 12：clipScore 只落到 clipScore，**绝不写入 vecScore**
      clipRank: hasClip ? clip!.rank : undefined,
      clipScore: hasClip ? clip!.score : undefined,
      pinyinRank,
      // 校验回填命中词：仅音节边界对齐的候选有回填词（假阳性/超限额候选的拼音贡献已在上面剥离）
      matchedPinyinText: pinyinVerifyMap?.get(fp)?.matchedText,
      nameBoost,
      realNameBoost,
      score: weightedRrfScore(
        {
          ftsRank: effectiveFtsRank,
          vecRank: vec?.rank,
          nameBoost,
          realNameBoost,
          exactRank,
          vecScore: vec?.score,
          vectorDamping,
          ftsDamping,
          maxScoreCap,
          clipRank: hasClip ? clip!.rank : undefined,
          pinyinRank
        },
        HYBRID_SEARCH_WEIGHTS_WITH_PINYIN
      ),
      hasLiteral,
      matchedChunk: mergedMatchedChunk,
      matchedChunks: mergedMatchedChunks,
      ...(searchProvenance ? { searchProvenance } : {})
    })
  }
  candidates.sort((a, b) => {
    const diff = b.score - a.score
    if (diff !== 0) return diff
    const realNameDiff = (b.realNameBoost ?? 0) - (a.realNameBoost ?? 0)
    if (realNameDiff !== 0) return realNameDiff
    const exactDiff =
      (a.exactRank ?? Number.MAX_SAFE_INTEGER) - (b.exactRank ?? Number.MAX_SAFE_INTEGER)
    if (exactDiff !== 0) return exactDiff
    const nameDiff = b.nameBoost - a.nameBoost
    if (nameDiff !== 0) return nameDiff
    const aMin = Math.min(
      a.ftsRank ?? Number.MAX_SAFE_INTEGER,
      a.vecRank ?? Number.MAX_SAFE_INTEGER
    )
    const bMin = Math.min(
      b.ftsRank ?? Number.MAX_SAFE_INTEGER,
      b.vecRank ?? Number.MAX_SAFE_INTEGER
    )
    if (aMin !== bMin) return aMin - bMin
    return a.fileFingerprint.localeCompare(b.fileFingerprint)
  })
  return { candidates, nameMap }
}

/**
 * 内部构建 FS 未分析命中去重列表
 */
export function buildUnanalyzedHits(opts: {
  fsResult: OmniSearchFsItem[] | null
  candidates: HybridRankedCandidate[]
  nameMap: Map<string, NameMapEntry>
  poolSize: number
}): HybridUnanalyzedHit[] {
  const { fsResult, candidates, nameMap, poolSize } = opts
  if (!fsResult || !fsResult.length) return []
  const unanalyzedHits: HybridUnanalyzedHit[] = []
  const seenFp = new Set(candidates.map(c => c.fileFingerprint))
  const seenPath = new Set<string>()
  for (const c of candidates) {
    const p = nameMap.get(c.fileFingerprint)?.path
    if (p) seenPath.add(normalizeForCache(p))
  }
  for (const hit of fsResult) {
    if (!hit || !hit.path || !hit.name) continue
    if (hit.fileFingerprint && seenFp.has(hit.fileFingerprint)) continue
    const key = normalizeForCache(hit.path)
    if (seenPath.has(key)) continue
    seenFp.add(hit.fileFingerprint ?? '')
    seenPath.add(key)
    unanalyzedHits.push({
      path: hit.path,
      name: hit.name,
      fileFingerprint: hit.fileFingerprint ?? undefined
    })
    if (unanalyzedHits.length >= poolSize) break
  }
  return unanalyzedHits
}

/** 真实目录 FS 快速文件名检索（返回 null 表示失败/熔断/未启用） */
export async function queryFastFs(
  host: HybridSearchHost,
  workspaceDirectoryPath: string,
  keyword: string,
  poolSize: number
): Promise<OmniSearchFsItem[] | null> {
  if (host.fsBreaker.isOpen) return null
  if (!host.networkSignals) return []
  // 引擎未就绪属于常态冷启动/预热，非网络异常，静默预热且不计入熔断器失败，防止误触发 30s 熔断
  if (omniService.isReady?.() === false) {
    void omniClient.searchFastFs(workspaceDirectoryPath, keyword, poolSize)
    return null
  }
  try {
    const resp = await omniClient.searchFastFs(workspaceDirectoryPath, keyword, poolSize)
    if (!resp || !Array.isArray(resp.items)) {
      host.fsBreaker.recordFailure()
      return null
    }
    host.fsBreaker.recordSuccess()
    return resp.items.slice(0, poolSize)
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(LogCategory.VIRTUAL_DIRECTORY, '[HybridSearchArbiter] FS 快速文件名检索失败: ', msg)
    return null
  }
}

/** 将指纹列表与基础过滤条件取交集返回允许集合 */
export function filterMembersFromBase(
  db: Database.Database,
  fingerprints: string[],
  whereClauses: string[],
  queryParams: any[]
): Set<string> {
  if (fingerprints.length === 0) return new Set<string>()
  const placeholders = fingerprints.map(() => '?').join(',')
  const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : ''
  const sql = `
    SELECT DISTINCT wf.file_fingerprint AS file_fingerprint
    FROM workspace_files wf
    WHERE wf.file_fingerprint IN (${placeholders})
      ${extraWhere}
  `
  try {
    const rows = db.prepare(sql).all(...fingerprints, ...queryParams) as Array<{
      file_fingerprint: string
    }>
    return new Set(rows.map(r => r.file_fingerprint))
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 向量候选基础过滤失败，放行全部: ',
      msg
    )
    // 过滤失败时放行全部，主查询的分页 WHERE 仍会兜底过滤
    return new Set(fingerprints)
  }
}

/** 批量加载文件名（name/smart_name/path）用于 NameMatch 提升与 FS 去重 */
export function queryNameMap(
  db: Database.Database,
  fileFingerprints: string[]
): Map<string, NameMapEntry> {
  const map = new Map<string, NameMapEntry>()
  if (fileFingerprints.length === 0) return map
  const placeholders = fileFingerprints.map(() => '?').join(',')
  const sql = `
    SELECT wf.file_fingerprint AS file_fingerprint,
           wf.name AS name,
           f.smart_name AS smart_name,
           wf.path AS path
    FROM workspace_files wf
    LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
    WHERE wf.file_fingerprint IN (${placeholders})
  `
  try {
    const rows = db.prepare(sql).all(...fileFingerprints) as Array<{
      file_fingerprint: string
      name: string | null
      smart_name: string | null
      path: string | null
    }>
    for (const r of rows) {
      const existing = map.get(r.file_fingerprint)
      if (existing) {
        if (r.name) {
          if (!existing.allNames) {
            existing.allNames = existing.name ? [existing.name] : []
          }
          if (!existing.allNames.includes(r.name)) {
            existing.allNames.push(r.name)
          }
        }
        if (!existing.smartName && r.smart_name) existing.smartName = r.smart_name
        if (!existing.path && r.path) existing.path = r.path
      } else {
        map.set(r.file_fingerprint, {
          name: r.name ?? undefined,
          allNames: r.name ? [r.name] : undefined,
          smartName: r.smart_name ?? undefined,
          path: r.path ?? undefined
        })
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(LogCategory.VIRTUAL_DIRECTORY, '[HybridSearchArbiter] 文件名映射查询失败: ', msg)
  }
  return map
}
