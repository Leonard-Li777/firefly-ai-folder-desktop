/**
 * 混合检索仲裁器窄 Host 契约与共享类型定义
 * apps/desktop/src/electron/runtime-services/filesystem/virtual-directory-service/hybrid-search-host.ts
 *
 * 严格单向 DAG 底层：仅依赖外部类型与门禁类型，严禁导入 HybridSearchArbiter 或任何检索子模块。
 */

import type Database from 'better-sqlite3'
import type { PinyinMatchType } from '../../utils/pinyin-text'
import type { EndpointCircuitBreaker } from './clip-gate'

export type SearchMatchedChunkSource =
  | 'gemma'
  | 'wemm_av'
  | 'stage3_summary'
  | 'stage3_speech'
  | 'chunk_tag'

export type WeMMDegradationReason =
  | 'wave_active'
  | 'not_warm_resident'
  | 'no_v5_vectors'
  | 'route5_error'

export interface SearchProvenance {
  gemmaScore?: number
  gemmaRank?: number
  wemmAvScore?: number
  wemmAvRank?: number
  wemmActiveRoutes?: Array<4 | 5>
  wemmDegradationReason?: WeMMDegradationReason
  stage3TextMatch?: {
    kind: 'summary' | 'speech' | 'both'
    startSec: number
    endSec: number
    snippet?: string
  }
}

export interface WeMMSearchStatus {
  activeRoutes: Array<4 | 5>
  degradationReason?: WeMMDegradationReason
  waveSlot?: 'av_embed' | 'av_video'
  waveWorkspaceId?: number
}

export interface MatchedChunkItem {
  chunkIndex: number
  startSec: number
  endSec: number
  repPtsSec?: number
  seekSec?: number
  similarity?: number
  source?: SearchMatchedChunkSource
  stage3Kind?: 'summary' | 'speech' | 'both'
  snippet?: string
}

export interface Stage3SegmentMatchHit {
  rank: number
  matchedChunk: MatchedChunkItem
  matchedChunks: MatchedChunkItem[]
  stage3TextMatch: NonNullable<SearchProvenance['stage3TextMatch']>
}

/** 已融合的已分析候选 */
export interface HybridRankedCandidate {
  fileFingerprint: string
  /** 1-based FTS5 BM25 排名 */
  ftsRank?: number
  /** 1-based 向量排名（经基础过滤后重排） */
  vecRank?: number
  /** 1-based 精确标识符匹配排名 */
  exactRank?: number
  /** 向量相似度（0~1） */
  vecScore?: number
  /** 工单 12：CLIP 文本第 5 路排名（1-based，缺失即该路未命中） */
  clipRank?: number
  /**
   * 工单 12：CLIP 文本相似度（0~1）。
   * **只用于准入判定**，绝不写入 `vecScore`——两者是不同嵌入空间的余弦，混算会污染向量路语义。
   */
  clipScore?: number
  /** 拼音正排索引第 6 路排名（1-based，缺失即该路未命中） */
  pinyinRank?: number
  /**
   * 拼音路校验回填的命中中文词（音节边界对齐，供 `<mark>` 高亮与 matchedPinyinCandidate 回显）。
   * 跨音节假阳性（如 anxiao 对 kehuanxiaoshuo）在回填阶段即被丢弃，不会出现在此。
   */
  matchedPinyinText?: string
  /** 文件名提升分（0~1） */
  nameBoost: number
  /** 真实文件名（workspace_files.name）分层匹配分（0~1：全等 1.0 > 去扩展名主干全等 0.85 > 前缀 0.6 > 子串 0.45） */
  realNameBoost?: number
  /** 加权 RRF 融合分数 */
  score: number
  /** 是否存在字面命中（FTS 命中或文件名全子串命中） */
  hasLiteral: boolean
  /** 命中的视频时序切片（最高分切片，向前兼容跳轴） */
  matchedChunk?: MatchedChunkItem
  /** 命中的多个视频时序切片（同视频多片段命中，抽帧预览 Grid 模式） */
  matchedChunks?: MatchedChunkItem[]
  /** 检索分路来源可观测载荷 */
  searchProvenance?: SearchProvenance
}

/**
 * 拼音路校验回填命中（verifyPinyinCandidates 产物）。
 *
 * 分级口径（设计文档 §5.3）：全拼精确 > 全拼音节切片 > 首字母缩写；
 * 列间口径：name / smart_name / tags > description。
 */
export interface PinyinVerifyHit {
  /** 音节边界对齐的命中中文词（<mark> 高亮与 matchedPinyinCandidate 回显目标） */
  matchedText: string
  /** 命中类型 */
  type: PinyinMatchType
  /** 命中列（列间优先级排序用） */
  column: 'name' | 'smart_name' | 'tags' | 'description'
  /** 产生该命中的查询 token */
  token: string
}

/** 真实目录实时 FS 检索到的未分析文件命中 */
export interface HybridUnanalyzedHit {
  path: string
  name: string
  fileFingerprint?: string
}

/** 三路候选源的降级状态（true = 该路失败/被熔断跳过） */
export interface HybridSearchFailures {
  fts: boolean
  vector: boolean
  fs: boolean
  /**
   * 工单 12：CLIP 文本第 5 路是否失败/熔断。
   * 可选字段，且**不影响**既有四路的失败语义——第 5 路是可选增强，
   * 它的失败不应让调用方把整次检索标成降级。
   */
  clip?: boolean
}

/** 混合检索融合池结果 */
export interface VideoChunkCandidateInterval {
  chunkIndex: number
  startSec: number
  endSec: number
  similarity: number
  repPtsSec?: number
}

export interface MergedShotInterval {
  chunkIndex: number
  startSec: number
  endSec: number
  repPtsSec: number
  seekSec: number
  similarity: number
}

export interface HybridRankPool {
  /** 已分析候选（按分数降序） */
  candidates: HybridRankedCandidate[]
  /** 真实目录未分析命中（已去重，按 fs 顺序） */
  unanalyzedHits: HybridUnanalyzedHit[]
  failures: HybridSearchFailures
  /** 融合池总数（candidates + unanalyzedHits，供分页 total 近似） */
  total: number
  /**
   * 工单 13：冷态 CLIP 第 5 路的**延迟结果句柄**（phase3 追加用）。
   *
   * 冷态下第 5 路要等模型加载（预算 6000ms），绝不能并入 phase2 —— 否则首屏被拖慢一个量级。
   * 但它也不该被丢掉：把 promise 交给上层，由 session 在 phase2 派发之后异步等待并作为 phase3 追加。
   *
   * - 热态：undefined（结果已并入 phase2，不需要二次刷新）
   * - 冷态：Promise，resolve 为 null 表示本路失败/熔断（不派发 phase3）
   */
  pendingClip?: Promise<Array<{ fileFingerprint: string; rank: number; score: number }> | null>
  /** 会话级 WeMM 音画检索双路状态（即使 0 命中也透传） */
  wemmSearchStatus?: WeMMSearchStatus
}

/** 混合检索上下文（基础过滤条件由 TagTreeQuery.buildFilterQuery 提供，不含 searchKeyword 自身的 LIKE 条件） */
export interface HybridSearchContext {
  /** 已 trim 且非空的搜索词 */
  keyword: string
  /** 基础过滤条件（可选标签、工作区路径、includeUnanalyzed、状态等） */
  whereClauses: string[]
  queryParams: any[]
  /** 仅真实目录模式提供：触发 FS 实时文件名检索并追加未分析命中 */
  workspaceDirectoryPath?: string
  /**
   * 当前工作区 ID（Ticket 09 / Spec §4.8）：
   * 中文双字短词倒排点查快道的工作区隔离过滤依据。
   * 未提供时若能从 workspaceDirectoryPath 解析出根工作区则自动回填，解析失败则安全跳过快道走 LIKE 兜底。
   */
  workspaceId?: number
  poolSize?: number
  /** 调用方可直接注入查询向量（测试复用 / 避免重复编码） */
  queryEmbedding?: number[]
  /** 用户可调语义匹配度阈值（0.25 ~ 0.60，默认 0.35） */
  similarityThreshold?: number
  /** 外部 Skill API 精确等值下推开关 */
  exactMinScore?: boolean
  /** 外部 Skill API 独立视频切片门限（默认 0.45） */
  videoMinScore?: number
  /** 可选取消信号：Phase 1 结束后若已 aborted 则同时跳过 onPhase1 与 Phase 2 起跑 */
  signal?: AbortSignal
}

/** passage 切片选项 */
export interface SplitPassagesOptions {
  maxPassages?: number
  windowChars?: number
}

/** 向量命中（经基础过滤裁剪后的重排结果） */
export interface VectorMatch {
  fileFingerprint: string
  score: number
  rank: number
  matchedChunk?: MatchedChunkItem
  matchedChunks?: MatchedChunkItem[]
}

/** 文件名映射条目 */
export interface NameMapEntry {
  name?: string
  /** 同指纹跨路径副本的全部物理文件名（避免多副本覆盖导致丢失真实文件名匹配） */
  allNames?: string[]
  smartName?: string
  path?: string
}

/** CLIP 文本第 5 路候选条目 */
export interface ClipCandidateHit {
  fileFingerprint: string
  rank: number
  score: number
}

/** 当前生效的嵌入档位与目标维度 */
export interface EmbeddingTarget {
  profile: 'classic_light' | 'gemma_unified'
  dim: number
}

/**
 * 窄 Host 接口：向三大深模块暴露最小依赖，避免任何循环依赖。
 */
export interface HybridSearchHost {
  readonly db: Database.Database
  readonly vectorBreaker: EndpointCircuitBreaker
  readonly fsBreaker: EndpointCircuitBreaker
  readonly clipBreaker: EndpointCircuitBreaker
  readonly networkSignals: boolean
  isClipWarm(now?: number): boolean
  markClipEncodeSuccess(epoch: number, now?: number): void
  resetClipWarmState(): void
  resolveEmbeddingTarget(): Promise<EmbeddingTarget>
  filterMembersFromBase(
    fingerprints: string[],
    whereClauses: string[],
    queryParams: any[]
  ): Set<string>
  queryNameMap(fileFingerprints: string[]): Map<string, NameMapEntry>
  queryTagBTreeCandidates(
    tokens: string[],
    extraWhere: string,
    queryParams: any[],
    poolSize: number,
    resolvedAliasLocale?: string
  ): string[]
  queryShortHanInvertedIndexCandidates(
    shortHanTokens: string[],
    workspaceId: number,
    poolSize: number
  ): string[] | null
}
