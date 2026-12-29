/**
 * 混合检索仲裁器（Hybrid Search Arbiter）
 * apps/desktop/src/electron/runtime-services/filesystem/virtual-directory-service/HybridSearchArbiter.ts
 *
 * 依据 ADR-0039 / PRD #679（Issue #682 分卷，Hybrid Search Everything 融合检索）：
 * 1. 加权 RRF（Reciprocal Rank Fusion）融合打分：
 *    Score(d) = W_FTS * RRF_fts(d) + W_VEC * RRF_vec(d) + W_NAME * NameMatch(d)
 *    RRF_x(d) = 1 / (K + rank_x(d))，rank 从 1 计
 * 2. 三重候选源（并行/近并行）：
 *    - 本地冷热双 FTS5 BM25（files_meta_fts / files_body_fts / files_pinyin_fts，层级归一加权融合）
 *    - Omni 向量检索（omniClient.searchVectors，embedding 来自 omniService.batchEmbedText，按当前嵌入档位编码）
 *    - 文件名提升（NameMatch：name/smart_name 全子串 = 1.0，否则 token 覆盖率）
 * 3. 真实目录实时 FS 快速文件名检索（searchFastFs）：未分析命中去重后追加至结果尾部
 * 4. 端点级熔断（EndpointCircuitBreaker）：连续失败达到阈值后进入冷却期，平滑降级
 *
 * 权重配置与层级期望：
 *   K = 60, W_FTS = 2.2, W_VEC = 1.6, W_NAME = 0.9
 *   期望层级：双轨命中（name 全子串 + 向量 top1）≈ 0.926 > FTS top1 ≈ 0.036 > 纯向量 top1 ≈ 0.026
 *   （已分析且仅文件名命中的文件分数 = 0.9，会高于纯向量 FTS 未命中的语义召回，属预期取舍）
 */

import Database from 'better-sqlite3'
import { LogCategory, logger, isTestEnvironment } from '@firefly/shared'
import type { Stage3Summary } from '@firefly/types'
import {
  VideoAvEnhancementDao,
  type Stage2ReadChunkCandidate
} from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import { WEMM_CHUNK_WINDOW_SEC } from '@firefly/core-engine/av-enhance/wemm-config-resolver'
import { parseWeMMVectorKey } from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import type {
  OmniMatchPassagesItem,
  OmniPassageMatch,
  OmniSearchFsItem
} from '../../../services/omni-client'
import { omniService } from '../../system/omni-service'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { PinyinQueryPlanner, isChineseLanguage } from './pinyin-query-expander'
import { queryPinyinCandidates, verifyPinyinCandidates } from './hybrid-candidates-pinyin'
import { FileDao } from '../../database/dao/file-dao'
import { getSchedulerService, type IdleTaskHandle } from '@pro/perf/scheduler'

import {
  HYBRID_SEARCH_POOL_SIZE,
  resolveSearchThresholds,
  type ResolvedSearchThresholds,
  CLIP_TEXT_WARM_WINDOW_MS,
  CLIP_BREAKER_THRESHOLD,
  CLIP_BREAKER_COOLDOWN_MS,
  CLIP_BREAKER_BACKOFF_FACTOR
} from './hybrid-search-constants'
import { EndpointCircuitBreaker, getClipTextWarmEpoch } from './clip-gate'
import { evaluateClipChannelPrecondition } from './channel-gate'
import {
  getRegisteredAvEnhanceRuntime,
  getRegisteredWeMMPolicyReader
} from '../../ai/av-enhance-runtime-registry'
import { repairStage3Summary } from '../../ai/stage3-segment-index'
import type {
  ClipCandidateHit,
  EmbeddingTarget,
  HybridRankedCandidate,
  HybridRankPool,
  HybridSearchContext,
  HybridSearchFailures,
  HybridSearchHost,
  HybridUnanalyzedHit,
  NameMapEntry,
  PinyinVerifyHit,
  SplitPassagesOptions,
  Stage3SegmentMatchHit,
  VectorMatch,
  WeMMSearchStatus
} from './hybrid-search-host'
import {
  queryExactPhraseCandidates as queryExactPhraseCandidatesImpl,
  queryFtsCandidates as queryFtsCandidatesImpl,
  queryRealFilenameCandidates as queryRealFilenameCandidatesImpl,
  queryShortHanInvertedIndexCandidates as queryShortHanInvertedIndexCandidatesImpl,
  queryStage3SegmentCandidates as queryStage3SegmentCandidatesImpl,
  queryTagBTreeCandidates as queryTagBTreeCandidatesImpl,
  queryVideoChunkTagCandidates as queryVideoChunkTagCandidatesImpl,
  resolveWorkspaceIdFromPath as resolveWorkspaceIdFromPathImpl,
  type VideoChunkTagMatchHit
} from './hybrid-candidates-lexical'
import {
  alignPassages as alignPassagesImpl,
  queryClipVectorCandidates as queryClipVectorCandidatesImpl,
  queryVectorCandidates as queryVectorCandidatesImpl,
  resolveEmbeddingTarget as resolveEmbeddingTargetImpl,
  resolveGlobalClipTextEnabled as resolveGlobalClipTextEnabledImpl,
  resolveWorkspaceClipTextEnabled as resolveWorkspaceClipTextEnabledImpl
} from './hybrid-candidates-vector'
import {
  buildRankedCandidates as buildRankedCandidatesImpl,
  buildUnanalyzedHits as buildUnanalyzedHitsImpl,
  filterMembersFromBase as filterMembersFromBaseImpl,
  queryFastFs as queryFastFsImpl,
  queryNameMap as queryNameMapImpl,
  type BuildRankedCandidatesOptions
} from './hybrid-ranking-and-assembly'
import { tryAugmentVecRankMapWithWeMMRoute5, type VecRankEntry } from './wemm-search-integration'
import {
  rerankGrayZoneCandidates,
  type CandidateRichMetadata,
  type DecisionGrayZoneRerankConfig
} from './decision-gray-zone-rerank'

export * from './hybrid-search-constants'
export * from './clip-gate'
export * from './channel-gate'
export * from './fusion'
export type {
  HybridRankedCandidate,
  PinyinVerifyHit,
  HybridUnanalyzedHit,
  HybridSearchFailures,
  VideoChunkCandidateInterval,
  MergedShotInterval,
  HybridRankPool,
  HybridSearchContext,
  SplitPassagesOptions
} from './hybrid-search-host'
export { formatExactPhraseQuery, sanitizeFtsQuery } from './hybrid-candidates-lexical'
export { mergeContinuousShotIntervals, cleanSearchQueryEntities } from './hybrid-candidates-vector'

export const WEMM_RRF_K = 60
export const WEMM_TOP_ANCHORS_PER_FILE = 3
export const WEMM_ROUTE5_OVERFETCH_MULTIPLIER = 2

export interface WeMMAnchorHit {
  chunkIdx: number
  startSec: number
  anchorSec: number
  score: number
}

export interface WeMMRouteSearchCandidate {
  vectorKey?: string
  fileFingerprint: string
  workspaceId?: string
  chunkIdx?: number
  startSec?: number
  score: number
}

export interface WeMMDualRouteFileHit {
  workspaceId: string
  fileFingerprint: string
  rrfScore: number
  route4Rank?: number
  route4Score?: number
  route5Rank?: number
  route5Score?: number
  topAnchors: WeMMAnchorHit[]
  stage3Summary?: Stage3Summary
}

export interface WeMMDualRouteSearchResult {
  hits: WeMMDualRouteFileHit[]
  active_routes: Array<4 | 5>
  degraded_single_route: boolean
  degradationReason?: 'wave_active' | 'not_warm_resident' | 'no_v5_vectors' | 'route5_error'
}

export interface WeMMRoute5Provider {
  isWaveActive(): boolean
  /** 返回当前活跃波次阶段（'stage2' 可抢占热复用，'stage3' 不自动切换仅降级提示） */
  getActiveWaveStage?: () => 'stage2' | 'stage3' | null
  /** 前台搜索抢占 Stage 2 后台任务并热复用已驻留的 wemm-embed-server */
  preemptStage2ForSearch?: <T>(fn: () => Promise<T>) => Promise<{ preempted: boolean; result?: T }>
  isWeMMWarmResident(): boolean
  hasWorkspaceV5Vectors?(workspaceId: string): boolean
  searchRoute4Vectors(query: string, topK: number): Promise<WeMMRouteSearchCandidate[]>
  /** 必须按 `encoderFilter: [5]` + `k' = 2k` 超取调用 Omni */
  searchRoute5Vectors(query: string, topK: number): Promise<WeMMRouteSearchCandidate[]>
  onDegradedSingleRoute?: () => void
}

/**
 * WeMM 两阶段文件级 RRF（Spec §2.2.2）：
 * - 阶段一：各路按 `(workspaceId, fileFingerprint)` 聚合；`[5]` 路保留单文件 Top-3 精确跳转锚点（`start_sec + chunk_idx * 20s`）；
 * - 阶段二：文件级 RRF（`k = 60`）融合 `[4]` 与 `[5]` 路，按融合分降序返回。
 */
export function fuseWeMMTwoStageFileRrf(params: {
  workspaceId: string
  route4Hits: readonly WeMMRouteSearchCandidate[]
  route5AllowedHits: ReadonlyArray<{
    fileFingerprint: string
    chunkIdx: number
    startSec: number
    score: number
  }>
  k?: number
  topK?: number
}): WeMMDualRouteFileHit[] {
  const rrfK = params.k ?? WEMM_RRF_K
  const wsId = String(params.workspaceId)

  // Stage 1A: [4] 路按 (workspace_id, file_fingerprint) 取最高分并排序
  const route4BestByFile = new Map<string, number>()
  for (const hit of params.route4Hits) {
    const prev = route4BestByFile.get(hit.fileFingerprint)
    if (prev === undefined || hit.score > prev) {
      route4BestByFile.set(hit.fileFingerprint, hit.score)
    }
  }
  const route4Ranked = Array.from(route4BestByFile.entries()).sort((a, b) => b[1] - a[1])
  const route4RankMap = new Map<string, number>()
  route4Ranked.forEach(([fp], idx) => route4RankMap.set(fp, idx + 1))

  // Stage 1B: [5] 路（已过批量 SQLite 权限/孤儿过滤）按文件聚合，保留 Top-3 精确锚点
  const route5AnchorsByFile = new Map<string, WeMMAnchorHit[]>()
  for (const hit of params.route5AllowedHits) {
    const anchorSec = hit.startSec + hit.chunkIdx * WEMM_CHUNK_WINDOW_SEC
    const list = route5AnchorsByFile.get(hit.fileFingerprint) ?? []
    list.push({
      chunkIdx: hit.chunkIdx,
      startSec: hit.startSec,
      anchorSec,
      score: hit.score
    })
    route5AnchorsByFile.set(hit.fileFingerprint, list)
  }

  const route5TopAnchorsByFile = new Map<string, WeMMAnchorHit[]>()
  const route5BestByFile: Array<[string, number]> = []
  for (const [fp, anchors] of route5AnchorsByFile.entries()) {
    const dedupByChunk = new Map<number, WeMMAnchorHit>()
    for (const a of anchors) {
      const prev = dedupByChunk.get(a.chunkIdx)
      if (!prev || a.score > prev.score) dedupByChunk.set(a.chunkIdx, a)
    }
    const sorted = Array.from(dedupByChunk.values())
      .sort((a, b) => b.score - a.score || a.anchorSec - b.anchorSec)
      .slice(0, WEMM_TOP_ANCHORS_PER_FILE)
    if (sorted.length > 0) {
      route5TopAnchorsByFile.set(fp, sorted)
      route5BestByFile.push([fp, sorted[0].score])
    }
  }
  route5BestByFile.sort((a, b) => b[1] - a[1])
  const route5RankMap = new Map<string, number>()
  route5BestByFile.forEach(([fp], idx) => route5RankMap.set(fp, idx + 1))

  // Stage 2: 文件级 RRF (k = 60)
  const allFiles = new Set<string>([...route4RankMap.keys(), ...route5RankMap.keys()])
  const fused: WeMMDualRouteFileHit[] = []
  for (const fp of allFiles) {
    const r4 = route4RankMap.get(fp)
    const r5 = route5RankMap.get(fp)
    const rrfScore = (r4 ? 1 / (rrfK + r4) : 0) + (r5 ? 1 / (rrfK + r5) : 0)
    const topAnchors = route5TopAnchorsByFile.get(fp) ?? []
    fused.push({
      workspaceId: wsId,
      fileFingerprint: fp,
      rrfScore,
      route4Rank: r4,
      route4Score: route4BestByFile.get(fp),
      route5Rank: r5,
      route5Score: topAnchors[0]?.score,
      topAnchors
    })
  }

  fused.sort((a, b) => {
    if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore
    return a.fileFingerprint.localeCompare(b.fileFingerprint)
  })

  return typeof params.topK === 'number' && params.topK > 0 ? fused.slice(0, params.topK) : fused
}

/**
 * 严格标识符特征探针（Strict Identifier Probe）
 * 依据 Spec §3.3.1：
 * 1. 中英混排纯净抽取：使用 match 直接抽取纯净子串，杜绝中文字串污染捕获；
 * 2. 防日期误判：Hash 规则明确要求包含十六进制字母（[a-fA-F]），严禁将纯数字日期误判为短 Hash；
 * 3. 显式排除公历年份与纯数字。
 */
export class IdentifierProbe {
  // 1. 下划线编程变量与错误码 (支持 handle_auth_token, ERR_403, STATUS_TIMEOUT): 至少包含一个下划线且长度 >= 5
  private static readonly RE_UNDERSCORE_IDENTIFIER = /[A-Za-z0-9]{2,}_[A-Za-z0-9_]{2,}/g

  // 2. 发票号与业务流水单号 (支持多段连字符与后缀，绝不截断 INV-2026-088, PO-99120)
  private static readonly RE_INVOICE_SERIAL = /[A-Za-z]{2,5}-\d{2,}(?:-[A-Za-z0-9]+)*/g

  // 3. 严格小驼峰编程变量/函数 (前缀至少2个小写字母，紧随大写字母，排除 iPhone/iPad): getUserInfo, parseTokens
  private static readonly RE_CAMEL_CASE = /\b[a-z]{2,}(?:[A-Z][a-z0-9]+)+\b/g

  // 4. 标准 UUID 与十六进制短 Hash (要求至少包含一个十六进制字母 a-f，防止 20251016 等纯数字日期误判):
  private static readonly RE_UUID = /[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}/g
  private static readonly RE_HEX_HASH =
    /\b(?=[0-9a-fA-F]{7,40}\b)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]+\b/g

  /** 判定查询串中是否存在强标识符模式，返回抽取的纯净标识符列表 */
  public static extractIdentifiers(query: string): string[] {
    const trimmed = query.trim()
    if (!trimmed) return []

    // 显式排除公历年份与纯短数字 (如 2024, 2025, 2026)
    if (/^\b(19|20)\d{2}\b$/.test(trimmed) || /^\d+$/.test(trimmed)) {
      return []
    }

    const matches = new Set<string>()

    // 使用 match 全局匹配直接抽取纯净子串，杜绝中英混排污染
    const underscores = query.match(this.RE_UNDERSCORE_IDENTIFIER) || []
    const invoices = query.match(this.RE_INVOICE_SERIAL) || []
    const camelCases = query.match(this.RE_CAMEL_CASE) || []
    const uuids = query.match(this.RE_UUID) || []

    // 剔除已抽取的复合标识符与 UUID，避免将其子串误判为独立 Hash
    let queryForHash = query
    for (const token of [...uuids, ...invoices, ...underscores]) {
      queryForHash = queryForHash.replace(token, ' ')
    }
    const hexHashes = queryForHash.match(this.RE_HEX_HASH) || []

    for (const m of [...underscores, ...invoices, ...camelCases, ...uuids, ...hexHashes]) {
      if (!/^\d+$/.test(m) && !/^(19|20)\d{2}$/.test(m)) {
        matches.add(m)
      }
    }

    return Array.from(matches)
  }
}

/**
 * 将正文切分为用于段落级语义对齐的候选片段：
 * 1. 优先按自然段落（空行分隔），
 * 2. 退化为按句子（中英文句号/问号/叹号/分号）切分，
 * 3. 超长段落以滑动窗口截断，总量封顶 maxPassages。
 */
export function splitPassages(text: string, options: SplitPassagesOptions = {}): string[] {
  const maxPassages = Math.max(1, Math.floor(options.maxPassages ?? 15))
  const windowChars = Math.max(50, Math.floor(options.windowChars ?? 200))
  if (!text || typeof text !== 'string') return []
  const cleanText = text
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
  if (!cleanText) return []

  // 1. 自然段落优先
  let units = cleanText
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(v => !!v && v.length > 0)
  if (units.length < 2) {
    // 2. 退化按句子切分
    const sentences: string[] = []
    for (const part of cleanText.split(/(?<=[。！？!?；;])\s*/)) {
      const s = part.trim()
      if (s) sentences.push(s)
    }
    units = sentences.length >= 2 ? sentences : [cleanText]
  }

  // 3. 长单元滑窗截断
  const passages: string[] = []
  for (const unit of units) {
    if (passages.length >= maxPassages) break
    if (unit.length <= windowChars) {
      passages.push(unit)
      continue
    }
    let idx = 0
    while (idx < unit.length) {
      if (passages.length >= maxPassages) break
      passages.push(unit.slice(idx, idx + windowChars))
      idx += windowChars
    }
  }
  return passages.slice(0, maxPassages)
}

/**
 * 生产 reconciler 定时器工厂：setInterval + unref。
 * unref 是承重件——arbiter 为长生命周期对象且无销毁时点，若定时器引用事件循环，
 * 进程退出会被无限期挂住（人工裁定项③的生命周期要求）。
 */
const defaultPinyinReconcileTimerFactory = (cb: () => void, ms: number): { clear: () => void } => {
  const handle = setInterval(cb, ms)
  ;(handle as { unref?: () => void }).unref?.()
  return { clear: () => clearInterval(handle) }
}

/**
 * 混合检索仲裁器：编排 FTS5 / 向量 / 文件名三路信号并按加权 RRF 融合，
 * 真实目录模式下补充 FS 实时未分析命中。构造函数支持注入熔断器便于单测。
 */
/** [J-09] 拼音补写空闲通道最小接缝（与 @pro/perf/scheduler.runWhenIdle 同签名子集） */
type PinyinIdleScheduler = {
  runWhenIdle: (
    id: string,
    fn: () => void | Promise<void> | boolean | Promise<boolean>,
    opts?: { priority?: 'normal' | 'startup-deferred' }
  ) => IdleTaskHandle
}

const fallbackAvEnhanceDaoCache = new WeakMap<Database.Database, VideoAvEnhancementDao>()

function resolveSharedAvEnhanceDao(
  db: Database.Database,
  explicitDao?: VideoAvEnhancementDao,
  resolveBoundAccountId?: (workspaceId: string) => string | null
): VideoAvEnhancementDao {
  if (explicitDao) return explicitDao
  if (!resolveBoundAccountId) {
    const runtime = getRegisteredAvEnhanceRuntime()
    if (runtime && runtime.db === db) {
      return runtime.dao
    }
    const cached = fallbackAvEnhanceDaoCache.get(db)
    if (cached) return cached
  }

  const defaultResolver: (workspaceId: string) => string | null =
    resolveBoundAccountId ??
    (() => getRegisteredWeMMPolicyReader()?.resolveCurrentAccountId() ?? null)
  const getQuotaPolicy = () =>
    getRegisteredWeMMPolicyReader()?.getQuotaPolicy() ?? {
      freeCapRatio: 0.6,
      freeMaxCapSec: 300,
      shortVideoExemptSec: 3
    }

  const dao = new VideoAvEnhancementDao(db, {
    resolveBoundAccountId: defaultResolver,
    getQuotaPolicy
  })
  if (!resolveBoundAccountId) {
    fallbackAvEnhanceDaoCache.set(db, dao)
  }
  return dao
}

/**
 * 读路径 Stage 3 摘要独立入口（供 `HybridSearchArbiter.getStage3SummaryForRead` 与 IPC 详情/预览复用）
 * 权益边界（Spec v1.7.2）：会员权限仅在写路径控制是否全片增强，读路径零 Pro→Free 过滤门禁。
 */
export function readStage3SummaryForFile(
  db: Database.Database,
  workspaceId: string | number,
  fileFingerprint: string,
  dao?: VideoAvEnhancementDao
): Stage3Summary | null {
  const wsId = String(workspaceId)
  const effectiveDao = resolveSharedAvEnhanceDao(db, dao)
  const segments = effectiveDao.getVideoSegments(wsId, fileFingerprint)
  const seg0 = segments.find(s => s.seg_index === 0)
  if (!seg0 || !seg0.stage3_summary_json) return null
  try {
    return repairStage3Summary(JSON.parse(seg0.stage3_summary_json) as Stage3Summary)
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[HybridSearchArbiter] 解析 stage3_summary_json 失败 (${fileFingerprint}): ${
        err instanceof Error ? err.message : String(err)
      }`
    )
    return null
  }
}

export class HybridSearchArbiter {
  private readonly vectorBreaker: EndpointCircuitBreaker
  private readonly fsBreaker: EndpointCircuitBreaker
  /**
   * 工单 12：CLIP 文本第 5 路**独立熔断器**。
   * 绝不复用 `vectorBreaker`：文本塔缺模型/未加载是常态（可选能力），
   * 若共用熔断器，CLIP 连续失败会连带关掉既有 Bekko 向量路，属严重回归。
   */
  private readonly clipBreaker: EndpointCircuitBreaker
  private readonly networkSignals: boolean
  /** [J-09] 拼音补写空闲通道：搜索路径只负责挂起任务，不执行任何写事务 */
  private readonly pinyinIdleScheduler: PinyinIdleScheduler
  /** 同一实例内去重：避免 30s tick 与搜索 tick 重复挂起同一空闲片 */
  private pinyinIdleHandle: IdleTaskHandle | null = null
  /** 上次 CLIP 文本编码成功的时间戳（0 = 从未成功 ⇒ 冷态） */
  private lastClipSuccessAt = 0
  /** 上次成功时的热态纪元（与当前纪元不一致 ⇒ 已发生引擎重启 ⇒ 冷态） */
  private lastClipWarmEpoch = -1
  /** 会话级去重：WeMM 单路降级告警键 (`${workspaceId}:${reason}`) */
  private readonly wemmDegradedWarnedKeys = new Set<string>()
  /** 可选 Phase 2 灰区精排配置（零侵入 Phase 1） */
  private readonly decisionRerank?: DecisionGrayZoneRerankConfig

  constructor(
    private readonly db: Database.Database,
    options?: {
      vectorBreaker?: EndpointCircuitBreaker
      fsBreaker?: EndpointCircuitBreaker
      clipBreaker?: EndpointCircuitBreaker
      /** 是否启用 Omni 网络信号（向量/FS/段落对齐）。默认测试环境关闭，避免真实 38200 端口请求拖慢单测 */
      networkSignals?: boolean
      /**
       * 是否启用 reconciler 定时器驱动（人工裁定项③）。默认非测试环境开启——
       * 无搜索会话时（如后台无检索的纯索引写入路径）也能周期性刷新拼音索引。
       * 测试环境默认关闭（由 searchHybrid 内的节流 tick 驱动，行为与既有用例一致）。
       */
      enablePinyinReconcileTimer?: boolean
      /** 测试注入：假定时器工厂（生产用 setInterval，句柄 unref 防常驻） */
      pinyinReconcileTimerFactory?: (cb: () => void, ms: number) => { clear: () => void }
      /** [J-09] 空闲通道注入（生产走 @pro/perf/scheduler 单例；测试可同步直跑） */
      idleScheduler?: PinyinIdleScheduler
      /** 可选 Phase 2 灰区精排配置（严格在 onPhase1 后、zvec 融合池后执行） */
      decisionRerank?: DecisionGrayZoneRerankConfig
    }
  ) {
    this.vectorBreaker = options?.vectorBreaker ?? new EndpointCircuitBreaker()
    this.fsBreaker = options?.fsBreaker ?? new EndpointCircuitBreaker()
    this.clipBreaker =
      options?.clipBreaker ??
      new EndpointCircuitBreaker(
        CLIP_BREAKER_THRESHOLD,
        CLIP_BREAKER_COOLDOWN_MS,
        () => Date.now(),
        CLIP_BREAKER_BACKOFF_FACTOR
      )
    this.networkSignals = options?.networkSignals ?? !isTestEnvironment()
    this.decisionRerank = options?.decisionRerank
    this.pinyinIdleScheduler = options?.idleScheduler ?? {
      runWhenIdle: (id, fn, opts) =>
        getSchedulerService().runWhenIdle(id, fn, { priority: opts?.priority ?? 'normal' })
    }

    const timerEnabled = options?.enablePinyinReconcileTimer ?? !isTestEnvironment()
    if (timerEnabled) {
      const factory = options?.pinyinReconcileTimerFactory ?? defaultPinyinReconcileTimerFactory
      this.pinyinReconcileTimer = factory(
        () => this.reconcilePinyinIndexTick(),
        HybridSearchArbiter.PINYIN_RECONCILE_INTERVAL_MS
      )
    }
  }

  /**
   * 释放 arbiter 持有的 reconciler 定时器。
   * 生产实例为长生命周期（不调用）；测试与热重载路径调用，防止定时器持有已关闭的 db 连接。
   */
  dispose(): void {
    if (this.pinyinReconcileTimer) {
      this.pinyinReconcileTimer.clear()
      this.pinyinReconcileTimer = null
    }
    this.pinyinIdleHandle?.cancel()
    this.pinyinIdleHandle = null
  }

  /**
   * 文本塔是否热态：仅**成功**编码会刷新时间戳（工单 12 AC4）。
   *
   * 冷/热态决定超时预算（6000 vs 800ms），`coldStart` 响应字段只用于埋点、不参与判定——
   * 引擎侧「是否冷」与 desktop 侧「上次成功多久」是两件事，后者才是首屏延迟的真实预测器。
   */
  private isClipWarm(now: number = Date.now()): boolean {
    return (
      this.lastClipSuccessAt > 0 &&
      // 纪元不一致 ⇒ 期间发生过 Omni（重）启动，模型可能已重新冷加载
      this.lastClipWarmEpoch === getClipTextWarmEpoch() &&
      now - this.lastClipSuccessAt <= CLIP_TEXT_WARM_WINDOW_MS
    )
  }

  /** 构造窄 Host 视图供三大深模块单向消费 */
  private getHost(): HybridSearchHost {
    return {
      db: this.db,
      vectorBreaker: this.vectorBreaker,
      fsBreaker: this.fsBreaker,
      clipBreaker: this.clipBreaker,
      networkSignals: this.networkSignals,
      isClipWarm: (now?: number) => this.isClipWarm(now),
      markClipEncodeSuccess: (epoch: number, now?: number) => {
        this.lastClipSuccessAt = now ?? Date.now()
        this.lastClipWarmEpoch = epoch
      },
      resetClipWarmState: () => {
        this.lastClipSuccessAt = 0
      },
      resolveEmbeddingTarget: () => this.resolveEmbeddingTarget(),
      filterMembersFromBase: (fingerprints, whereClauses, queryParams) =>
        this.filterMembersFromBase(fingerprints, whereClauses, queryParams),
      queryNameMap: fileFingerprints => this.queryNameMap(fileFingerprints),
      queryTagBTreeCandidates: (tokens, extraWhere, queryParams, poolSize, resolvedAliasLocale) =>
        this.queryTagBTreeCandidates(
          tokens,
          extraWhere,
          queryParams,
          poolSize,
          resolvedAliasLocale
        ),
      queryShortHanInvertedIndexCandidates: (shortHanTokens, workspaceId, poolSize) =>
        this.queryShortHanInvertedIndexCandidates(shortHanTokens, workspaceId, poolSize)
    }
  }

  private static lastPinyinReconcileAt = 0

  /** reconciler tick 间隔（与 searchHybrid 内节流同一常量） */
  private static readonly PINYIN_RECONCILE_INTERVAL_MS = 30_000

  /** 定时器句柄（可 clear；生产为 setInterval 的 Timeout，测试为注入的假定时器） */
  private pinyinReconcileTimer: { clear: () => void } | null = null

  /** 判断绑定的 better-sqlite3 连接是否已关闭（兼容单测未定义 open 字段的 mock 对象） */
  private isDbClosed(): boolean {
    return !this.db || ('open' in this.db && this.db.open === false)
  }

  /**
   * [J-09] 拼音索引 reconciler tick：30s 节流**只挂起空闲任务**，搜索路径零同步写。
   *
   * 取代 10-18 的 syncWorkspaceEntities（向封闭词库注册工作区实体）——正排索引架构下
   * 不再有内存词库，工作区标签/路径名的拼音由索引侧 write-through 承载，
   * 此处只兜底覆盖不走 syncFTSTags 的变更路径（如触发器维护的 smart_name 更新）。
   * 只有只读探测到 pending / 历史缺口时才挂起空闲片（"有待补写数据才挂起"）。
   */
  private reconcilePinyinIndexTick(): void {
    // 连接已关闭（如语言/区域重载或退出关库）时自动销毁定时器与待执行空闲任务，避免反复在已关闭连接上探库
    if (this.isDbClosed()) {
      this.dispose()
      return
    }
    const now = Date.now()
    if (
      now - HybridSearchArbiter.lastPinyinReconcileAt <
      HybridSearchArbiter.PINYIN_RECONCILE_INTERVAL_MS
    ) {
      return
    }
    HybridSearchArbiter.lastPinyinReconcileAt = now
    if (this.pinyinIdleHandle) return

    this.pinyinIdleHandle = this.pinyinIdleScheduler.runWhenIdle(
      'db:j09:pinyin-reconcile',
      () => {
        this.pinyinIdleHandle = null
        if (this.isDbClosed()) {
          this.dispose()
          return
        }
        try {
          const dao = this.getFileDao()
          if (!dao.hasPinyinBacklog()) return
          // P1-D：优先消费 idx_files_pinyin_pending 标脏行（state=0 → 1/2），
          // 再以 hash reconciler 兜底外部绕过闸口的 smart_name / description 变更。
          dao.syncPinyinPendingBatch(50)
          dao.syncPinyinIndexDirty(50)
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err)
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] 拼音索引空闲 reconciler 失败:',
            msg
          )
        }
      },
      { priority: 'normal' }
    )
  }

  /** 懒构造 FileDao（与数据库服务共享同一 db 连接；仅用于拼音源字段收集与 reconciler） */
  private fileDaoInstance: FileDao | null = null
  private getFileDao(): FileDao {
    if (!this.fileDaoInstance) {
      this.fileDaoInstance = new FileDao(this.db)
    }
    return this.fileDaoInstance
  }

  /**
   * 执行混合检索并返回融合池（支持 Phase 1 流式快速回调）
   */
  async searchHybrid(
    context: HybridSearchContext,
    onPhase1?: (phase1Pool: HybridRankPool) => Promise<void> | void
  ): Promise<HybridRankPool> {
    const {
      keyword,
      whereClauses,
      queryParams,
      workspaceDirectoryPath,
      poolSize = HYBRID_SEARCH_POOL_SIZE,
      queryEmbedding,
      similarityThreshold,
      exactMinScore,
      videoMinScore
    } = context
    const thresholds = resolveSearchThresholds(similarityThreshold, {
      exactMinScore,
      videoMinScore
    })

    // Ticket 09：解析双字短词倒排点查快道的工作区隔离 ID。
    // 优先采用调用方显式注入的 workspaceId；否则尝试从 workspaceDirectoryPath 反查根工作区；
    // 两路皆不可得时快道安全跳过（走 LIKE 兜底），绝不放宽工作区隔离边界。
    const shortHanWorkspaceId =
      context.workspaceId ?? this.resolveWorkspaceIdFromPath(workspaceDirectoryPath)

    const failures: HybridSearchFailures = { fts: false, vector: false, fs: false }
    const attemptedFs = !!workspaceDirectoryPath

    // 0. [J-09] 搜索路径只做只读探测与挂起空闲片，拼音补写不在搜索事务内执行；
    //    reconcilePinyinIndexTick 内部 30s 节流，且写动作全部在 runWhenIdle 通道。
    //    语言门禁：仅当前界面语言为中文（zh*）时允许激活拼音搜索与拼音匹配。
    let currentLang = 'zh-CN'
    try {
      currentLang = ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
    } catch (err: unknown) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[HybridSearchArbiter] 读取 DEFAULT_LANGUAGE 失败，降级使用 zh-CN:',
        err
      )
    }
    const pinyinEnabled = isChineseLanguage(currentLang)
    // 写侧拼音正排索引保持持续对账（切回中文即用），不因当前语言为非中文而跳过空闲补写
    this.reconcilePinyinIndexTick()
    const plan = PinyinQueryPlanner.getInstance().plan(keyword, { language: currentLang })

    // 1. Phase 1 纯本地 SQLite 多路（零 Omni 网络请求）：Exact + RealFilename + FTS5/Tag/ShortHan + Pinyin
    const identifiers = IdentifierProbe.extractIdentifiers(keyword)
    const exactPromise =
      identifiers.length > 0
        ? Promise.resolve().then(() =>
            this.queryExactPhraseCandidates(
              identifiers,
              whereClauses,
              queryParams,
              poolSize,
              pinyinEnabled
            )
          )
        : Promise.resolve<string[]>([])
    const realNamePromise = Promise.resolve().then(() =>
      queryRealFilenameCandidatesImpl(this.db, keyword, whereClauses, queryParams, poolSize)
    )
    const ftsPromise = Promise.resolve().then(() =>
      this.queryFtsCandidates(
        keyword,
        whereClauses,
        queryParams,
        poolSize,
        shortHanWorkspaceId,
        pinyinEnabled
      )
    )
    // 拼音第 6 路：纯字母查询直接 MATCH files_pinyin_fts（设计文档 §5.2）。
    // 同步点查 <3ms，归入 Phase 1 快路——向量路的启动决策依赖它的命中结果。
    const pinyinPromise = plan.isPinyin
      ? Promise.resolve().then(() =>
          queryPinyinCandidates(this.db, plan, whereClauses, queryParams, poolSize)
        )
      : Promise.resolve<string[]>([])
    // 视频切片时间轴标签路：纯本地 SQLite 查询 file_chunk_tags，Phase 1 首屏即可命中并携带切片时间戳
    const chunkTagPromise = Promise.resolve().then(() =>
      queryVideoChunkTagCandidatesImpl(this.db, keyword, whereClauses, queryParams, poolSize)
    )
    // Stage 3 分段结构化索引路：纯本地 SQLite 查询 video_av_segment_fts / video_av_segment_index
    const stage3SegmentPromise =
      shortHanWorkspaceId != null
        ? Promise.resolve().then(() =>
            queryStage3SegmentCandidatesImpl(
              this.db,
              shortHanWorkspaceId,
              keyword,
              whereClauses,
              queryParams
            )
          )
        : Promise.resolve(new Map<string, Stage3SegmentMatchHit>())

    // Phase 1: 容错屏障（Promise.allSettled），单路异常记 warn 降级为空，绝不阻断首屏
    const [
      ftsSettled,
      exactSettled,
      realNameSettled,
      pinyinSettled,
      chunkTagSettled,
      stage3SegmentSettled
    ] = await Promise.allSettled([
      ftsPromise,
      exactPromise,
      realNamePromise,
      pinyinPromise,
      chunkTagPromise,
      stage3SegmentPromise
    ])

    let ftsResult: string[] | null = null
    if (ftsSettled.status === 'fulfilled') {
      ftsResult = ftsSettled.value
    } else {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[HybridSearchArbiter] Phase 1 FTS 路异常降级:',
        ftsSettled.reason
      )
    }
    const exactResult =
      exactSettled.status === 'fulfilled'
        ? exactSettled.value
        : (logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 1 Exact 路异常降级:',
            exactSettled.reason
          ),
          [])
    const realNameResult =
      realNameSettled.status === 'fulfilled'
        ? realNameSettled.value
        : (logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 1 真实文件名直达路异常降级:',
            realNameSettled.reason
          ),
          [])
    const pinyinResult =
      pinyinSettled.status === 'fulfilled'
        ? pinyinSettled.value
        : (logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 1 Pinyin 路异常降级:',
            pinyinSettled.reason
          ),
          [])

    if (ftsResult === null) failures.fts = true
    const ftsRankMap = new Map<string, number>()
    for (const [idx, fp] of (ftsResult ?? []).entries()) ftsRankMap.set(fp, idx + 1)

    const exactRankMap = new Map<string, number>()
    for (const [idx, fp] of (exactResult ?? []).entries()) exactRankMap.set(fp, idx + 1)

    const realNameRankMap = new Map<string, number>()
    for (const [idx, fp] of (realNameResult ?? []).entries()) realNameRankMap.set(fp, idx + 1)

    const pinyinRankMap = new Map<string, number>()
    for (const [idx, fp] of (pinyinResult ?? []).entries()) pinyinRankMap.set(fp, idx + 1)

    const chunkTagMap: Map<string, VideoChunkTagMatchHit> =
      chunkTagSettled.status === 'fulfilled'
        ? chunkTagSettled.value
        : (logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 1 视频切片标签路异常降级:',
            chunkTagSettled.reason
          ),
          new Map())

    const stage3SegmentMap: Map<string, Stage3SegmentMatchHit> =
      stage3SegmentSettled.status === 'fulfilled'
        ? stage3SegmentSettled.value
        : (logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 1 Stage 3 分段索引路异常降级:',
            stage3SegmentSettled.reason
          ),
          new Map())

    // 拼音路校验回填（设计文档 §5.3；Top-30 限量，主线程阻塞压在 10ms 内）
    let pinyinVerifyMap: Map<string, PinyinVerifyHit> | undefined
    if (pinyinRankMap.size > 0) {
      try {
        pinyinVerifyMap = verifyPinyinCandidates(
          () => this.getFileDao(),
          plan,
          Array.from(pinyinRankMap.keys())
        )
      } catch (err: unknown) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearchArbiter] 拼音校验回填异常，按空拼音继续:',
          err
        )
      }
    }

    // 若调用方在 Phase 1 结束前已取消，同时跳过 onPhase1 与 Phase 2 起跑，直接返回空结果
    if (context.signal?.aborted) {
      return {
        candidates: [],
        unanalyzedHits: [],
        failures: { ...failures },
        total: 0
      }
    }

    // 2. Step A（零 await 并发起跑 Phase 2 全部 Omni 异步任务，就地 .catch 防止 unhandledRejection）
    //    - searchFastFs 正式迁入 Phase 2，彻底实现 Phase 1 零 Omni 依赖；
    //    - getEmbeddingProfile() + CLIP 门禁封装进异步任务，绝不在 onPhase1 前 await Omni；
    //    - 仅当拼音路存在「通过音节边界校验的有效命中」（pinyinVerifyMap.size > 0）时才跳过向量与 CLIP，
    //      防止 trigram 假阳性（如跨音节碎片）误杀英文/语义向量召回。
    const pinyinHit = (pinyinVerifyMap?.size ?? 0) > 0
    const fsPromise: Promise<OmniSearchFsItem[] | null> = attemptedFs
      ? this.queryFastFs(workspaceDirectoryPath!, keyword, poolSize).catch((err: unknown) => {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 2 FastFS 路异常降级:',
            err
          )
          return null
        })
      : Promise.resolve(null)

    const vectorPromise: Promise<VectorMatch[] | null> = pinyinHit
      ? Promise.resolve(null)
      : this.queryVectorCandidates(
          keyword,
          queryEmbedding,
          whereClauses,
          queryParams,
          poolSize,
          thresholds,
          shortHanWorkspaceId
        ).catch((err: unknown) => {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 2 向量路异常降级:',
            err
          )
          return null
        })

    interface ClipTaskLaunch {
      shouldRunClip: boolean
      clipWarmAtStart: boolean
      clipPromise: Promise<ClipCandidateHit[] | null> | null
    }
    const clipLaunchPromise: Promise<ClipTaskLaunch> = pinyinHit
      ? Promise.resolve({ shouldRunClip: false, clipWarmAtStart: false, clipPromise: null })
      : (async (): Promise<ClipTaskLaunch> => {
          const orchestrator = ConfigOrchestrator.getInstance()
          const currentEmbeddingProfile = await omniService.getEmbeddingProfile()
          const globalClipEnabled =
            orchestrator.getValue<boolean>('AI_CLIP_TEXT_SEARCH_ENABLED') ?? true
          const isGlobalSearch = !context.workspaceId && !workspaceDirectoryPath
          const clipEnabled = isGlobalSearch
            ? this.resolveGlobalClipTextEnabled(globalClipEnabled)
            : shortHanWorkspaceId != null
              ? this.resolveWorkspaceClipTextEnabled(shortHanWorkspaceId, globalClipEnabled)
              : globalClipEnabled
          const currentLang = orchestrator.getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
          const clipPre = evaluateClipChannelPrecondition({
            profile: currentEmbeddingProfile,
            enabled: clipEnabled,
            lang: currentLang
          })
          const shouldRunClip =
            !this.clipBreaker.isOpen && Boolean(this.networkSignals) && clipPre.run
          const clipWarmAtStart = shouldRunClip ? this.isClipWarm() : false
          const clipPromise = shouldRunClip
            ? this.queryClipVectorCandidates(
                keyword,
                whereClauses,
                queryParams,
                poolSize,
                clipEnabled,
                thresholds,
                shortHanWorkspaceId
              )
            : null
          return { shouldRunClip, clipWarmAtStart, clipPromise }
        })().catch((err: unknown) => {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[HybridSearchArbiter] Phase 2 CLIP 前置预检异常降级:',
            err
          )
          return { shouldRunClip: false, clipWarmAtStart: false, clipPromise: null }
        })

    // 3. Step B（严格 happens-before 有序推流屏障）：先 await onPhase1 序列化发射 phase1，再收敛 Phase 2
    //    p1Pool 为独立不可变快照，p1Pool.unanalyzedHits 固定为 []（已入库未分析文件由 fieldCoverageRefs 覆盖）
    let p1NameMap: Map<string, NameMapEntry> | undefined
    if (onPhase1) {
      const p1 = this.buildRankedCandidates({
        keyword,
        ftsRankMap,
        exactRankMap,
        realNameRankMap,
        vecRankMap: new Map(),
        pinyinRankMap,
        pinyinVerifyMap,
        chunkTagMap,
        stage3SegmentMap,
        enablePinyin: pinyinEnabled
      })
      p1NameMap = p1.nameMap
      try {
        await onPhase1({
          candidates: [...p1.candidates],
          unanalyzedHits: [],
          failures: { ...failures },
          total: p1.candidates.length
        })
      } catch (err) {
        // 消费已起跑的 Phase 2 任务防 unhandledRejection，再上抛给调用方统一处置
        void Promise.allSettled([
          fsPromise,
          vectorPromise,
          clipLaunchPromise.then(r => r.clipPromise?.catch(() => null))
        ])
        throw err
      }
    }

    // 4. Step C（Phase 2 结算）：等待 FastFS + 向量 + 热态 CLIP 并发收口
    const [fsSettled, vectorSettled, clipLaunchSettled] = await Promise.allSettled([
      fsPromise,
      vectorPromise,
      clipLaunchPromise
    ])
    const fsResult = fsSettled.status === 'fulfilled' ? fsSettled.value : null
    if (attemptedFs && fsResult === null) failures.fs = true

    const vectorResult = vectorSettled.status === 'fulfilled' ? vectorSettled.value : null
    const { shouldRunClip, clipWarmAtStart, clipPromise } =
      clipLaunchSettled.status === 'fulfilled'
        ? clipLaunchSettled.value
        : { shouldRunClip: false, clipWarmAtStart: false, clipPromise: null }

    let clipResult: ClipCandidateHit[] | null = null
    /** 本轮是否真正等待并采纳了 CLIP 结果——只有采纳过才谈得上「失败」 */
    let clipJoined = false
    if (!pinyinHit && shouldRunClip && clipWarmAtStart && clipPromise) {
      try {
        clipResult = await clipPromise
        clipJoined = true
      } catch (err: unknown) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearchArbiter] CLIP 热态融合异常降级:',
          err
        )
        clipResult = null
        clipJoined = true
      }
    } else if (!pinyinHit && shouldRunClip && clipPromise) {
      void clipPromise.catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearchArbiter] CLIP 冷态后台编码异常（本轮不参与 phase2）: ',
          msg
        )
      })
    }
    const vecRankMap = new Map<string, VecRankEntry>()
    for (const v of vectorResult ?? []) {
      vecRankMap.set(v.fileFingerprint, {
        rank: v.rank,
        score: v.score,
        matchedChunk: v.matchedChunk,
        matchedChunks: v.matchedChunks
      })
    }

    // WeMM Route 5 双路增强融合（仅工作区检索且非拼音命中时，0ms 门控无 v5 向量/冷态/Wave 占用直接跳过）
    let wemmSearchStatus: WeMMSearchStatus | undefined
    if (!pinyinHit && shortHanWorkspaceId != null) {
      wemmSearchStatus = await tryAugmentVecRankMapWithWeMMRoute5({
        db: this.db,
        workspaceId: shortHanWorkspaceId,
        keyword,
        poolSize,
        thresholds,
        vectorResult,
        vecRankMap,
        whereClauses,
        queryParams,
        filterMembersFromBase: (fps, clauses, paramsList) =>
          this.filterMembersFromBase(fps, clauses, paramsList),
        searchWeMMDualRoute: req => this.searchWeMMDualRoute(req)
      })
    }
    if (vectorResult === null && vecRankMap.size === 0 && !pinyinHit) failures.vector = true

    // 工单 12：CLIP 命中转成 rankMap（null = 本路熔断/失败，空数组 = 门禁未过或无命中）
    const clipRankMap = new Map<string, { rank: number; score: number }>()
    // 冷态本轮根本没等待 CLIP，谈不上失败：标成 failures.clip 会让每一次首屏检索
    // 都上报「降级」，把可选增强的常态误报成故障。
    if (clipJoined && clipResult === null) failures.clip = true
    for (const c of clipResult ?? []) {
      clipRankMap.set(c.fileFingerprint, { rank: c.rank, score: c.score })
    }

    // 拼音路校验回填已在 Phase 1 前完成（见上）；此处直接消费 pinyinVerifyMap

    const p2 = this.buildRankedCandidates({
      keyword,
      ftsRankMap,
      exactRankMap,
      realNameRankMap,
      vecRankMap,
      clipRankMap,
      pinyinRankMap,
      pinyinVerifyMap,
      chunkTagMap,
      stage3SegmentMap,
      enablePinyin: pinyinEnabled,
      existingNameMap: p1NameMap,
      thresholds
    })
    let finalCandidates = p2.candidates
    if (
      this.decisionRerank &&
      (this.decisionRerank.isEnabled?.() ?? true) &&
      !context.signal?.aborted
    ) {
      const rerankResult = await rerankGrayZoneCandidates({
        keyword,
        candidates: p2.candidates,
        config: this.decisionRerank,
        externalSignal: context.signal,
        nameMap: p2.nameMap,
        loadCandidateRichMetadata: fps => this.loadGrayZoneCandidateRichMetadata(fps)
      })
      finalCandidates = rerankResult.candidates
    }
    const unanalyzedHits = this.buildUnanalyzedHits({
      fsResult,
      candidates: finalCandidates,
      nameMap: p2.nameMap,
      poolSize
    })

    return {
      candidates: finalCandidates,
      unanalyzedHits,
      failures,
      total: finalCandidates.length + unanalyzedHits.length,
      // 工单 13：仅当冷态发起且未并入 phase2 时，才交出 pendingClip Promise；
      // 热态（clipJoined）或未启用/跳过时必须为 undefined，严禁传出假 Promise
      pendingClip: shouldRunClip && !clipJoined && clipPromise ? clipPromise : undefined,
      ...(wemmSearchStatus ? { wemmSearchStatus } : {})
    }
  }

  /**
   * WeMM `[4]` + `[5]` 双路文件级 RRF 检索（Spec §2.2.2 / Ticket 07）：
   * - Wave 占用或 `wemm-omni-server` 未热驻留：0ms 回退 `[4]` 路，返回 `active_routes: [4], degraded_single_route: true`，
   *   会话去重 `logger.warn` 并累加 `degraded_single_route` 计数器；无 `v5` 向量记 `logger.debug`；
   * - 双路可用：`[5]` 路按 `k' = 2k` 超取，RRF 融合前执行单次批量 SQLite 权限/孤儿过滤（复用 Ticket 06 DAO），
   *   再经两阶段文件级 RRF（`k = 60`，保留 Top-3 精确锚点 `start_sec + chunk_idx * 20s`）输出。
   */
  async searchWeMMDualRoute(params: {
    workspaceId: string | number
    query: string
    topK?: number
    dao?: VideoAvEnhancementDao
    provider: WeMMRoute5Provider
    resolveBoundAccountId?: (workspaceId: string) => string | null
  }): Promise<WeMMDualRouteSearchResult> {
    const wsId = String(params.workspaceId)
    const topK = Math.max(1, Math.floor(params.topK ?? 20))
    const dao = resolveSharedAvEnhanceDao(this.db, params.dao, params.resolveBoundAccountId)

    const fallbackRoute4 = async (
      reason: 'wave_active' | 'not_warm_resident' | 'no_v5_vectors' | 'route5_error',
      degraded: boolean
    ): Promise<WeMMDualRouteSearchResult> => {
      if (reason === 'no_v5_vectors') {
        logger.debug(
          LogCategory.VIRTUAL_DIRECTORY,
          `[HybridSearchArbiter] 工作区 ${wsId} 尚无 WeMM v5 向量，仅执行 [4] 路检索`
        )
      } else {
        const warnKey = `${wsId}:${reason}`
        if (!this.wemmDegradedWarnedKeys.has(warnKey)) {
          this.wemmDegradedWarnedKeys.add(warnKey)
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            `[HybridSearchArbiter] WeMM [5] 路 0ms 降级回退 [4] 路 (workspace=${wsId}, reason=${reason})`
          )
        }
        if (degraded) {
          params.provider.onDegradedSingleRoute?.()
        }
      }

      const route4Hits = await params.provider.searchRoute4Vectors(params.query, topK)
      const hits = fuseWeMMTwoStageFileRrf({
        workspaceId: wsId,
        route4Hits,
        route5AllowedHits: [],
        k: WEMM_RRF_K,
        topK
      })
      return {
        hits,
        active_routes: [4],
        degraded_single_route: degraded,
        degradationReason: reason
      }
    }

    // 无 v5 向量：记 debug，不计为降级告警
    if (params.provider.hasWorkspaceV5Vectors && !params.provider.hasWorkspaceV5Vectors(wsId)) {
      return fallbackRoute4('no_v5_vectors', false)
    }

    // 后台 Wave 活跃时的优先级仲裁：
    // - Stage 2（音画联合检索模式）：搜索优先，协作暂停当前切片流并热复用 wemm-embed-server（零模型重载）；
    // - Stage 3（长视频深度理解）：不自动切换，0ms 回退 [4] 路并由通栏提示用户可手动暂停。
    const waveActive = params.provider.isWaveActive()
    const activeWaveStage = params.provider.getActiveWaveStage?.() ?? null
    const canPreemptStage2 =
      waveActive && activeWaveStage === 'stage2' && Boolean(params.provider.preemptStage2ForSearch)

    if (waveActive && !canPreemptStage2) {
      return fallbackRoute4('wave_active', true)
    }
    if (!waveActive && !params.provider.isWeMMWarmResident()) {
      return fallbackRoute4('not_warm_resident', true)
    }

    const route5TopK = topK * WEMM_ROUTE5_OVERFETCH_MULTIPLIER
    let stage2PreemptMissed = false
    const runRoute5 = async (): Promise<WeMMRouteSearchCandidate[] | null> => {
      if (canPreemptStage2 && params.provider.preemptStage2ForSearch) {
        const preemptRes = await params.provider.preemptStage2ForSearch(() =>
          params.provider.searchRoute5Vectors(params.query, route5TopK)
        )
        if (!preemptRes.preempted) {
          stage2PreemptMissed = true
          return null
        }
        return preemptRes.result ?? []
      }
      return params.provider.searchRoute5Vectors(params.query, route5TopK)
    }

    const [route4Hits, route5Result] = await Promise.all([
      params.provider.searchRoute4Vectors(params.query, topK),
      runRoute5().catch(err => {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[HybridSearchArbiter] WeMM [5] 路检索失败，回退 [4] 路 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return null
      })
    ])

    if (stage2PreemptMissed) {
      return fallbackRoute4('wave_active', true)
    }

    if (route5Result === null) {
      params.provider.onDegradedSingleRoute?.()
      const hits = fuseWeMMTwoStageFileRrf({
        workspaceId: wsId,
        route4Hits,
        route5AllowedHits: [],
        k: WEMM_RRF_K,
        topK
      })
      return {
        hits,
        active_routes: [4],
        degraded_single_route: true,
        degradationReason: 'route5_error'
      }
    }

    // 解析 [5] 路候选 chunk，并在 RRF 融合前执行单次批量 SQLite 权限/孤儿过滤
    const parsedRoute5: Array<{
      fileFingerprint: string
      chunkIdx: number
      startSec?: number
      score: number
    }> = []
    const filterCandidates: Stage2ReadChunkCandidate[] = []

    for (const raw of route5Result) {
      const parsedKey = raw.vectorKey ? parseWeMMVectorKey(raw.vectorKey) : null
      if (parsedKey && parsedKey.workspaceId !== wsId) continue
      const fileFingerprint = parsedKey?.fileFingerprint ?? raw.fileFingerprint
      const chunkIdx = parsedKey?.chunkIdx ?? raw.chunkIdx
      if (
        !fileFingerprint ||
        typeof chunkIdx !== 'number' ||
        !Number.isFinite(chunkIdx) ||
        chunkIdx < 0
      ) {
        continue
      }
      parsedRoute5.push({
        fileFingerprint,
        chunkIdx,
        startSec: raw.startSec,
        score: raw.score
      })
      filterCandidates.push({ fileFingerprint, chunkIdx })
    }

    const allowedChunks = dao.filterAllowedStage2ChunksForRead(wsId, filterCandidates)
    const allowedKeySet = new Set(allowedChunks.map(c => `${c.fileFingerprint}:${c.chunkIdx}`))

    // 批量查 seg_0 的 start_sec（单次 SQLite 查询）用于精确计算 start_sec + chunk_idx * 20s
    const startSecByFp = new Map<string, number>()
    const uniqueAllowedFps = Array.from(
      new Set(
        parsedRoute5
          .filter(c => allowedKeySet.has(`${c.fileFingerprint}:${c.chunkIdx}`))
          .map(c => c.fileFingerprint)
      )
    )
    if (uniqueAllowedFps.length > 0 && !this.isDbClosed()) {
      try {
        const placeholders = uniqueAllowedFps.map(() => '?').join(',')
        const rows = this.db
          .prepare(
            `SELECT file_fingerprint, start_sec FROM video_av_enhancements
             WHERE workspace_id = ? AND seg_index = 0 AND file_fingerprint IN (${placeholders})`
          )
          .all(wsId, ...uniqueAllowedFps) as Array<{ file_fingerprint: string; start_sec: number }>
        for (const r of rows) {
          startSecByFp.set(r.file_fingerprint, r.start_sec)
        }
      } catch (err) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[HybridSearchArbiter] 批量读取 seg_0 start_sec 失败，回退候选 startSec/0: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      }
    }

    const route5AllowedHits = parsedRoute5
      .filter(c => allowedKeySet.has(`${c.fileFingerprint}:${c.chunkIdx}`))
      .map(c => ({
        fileFingerprint: c.fileFingerprint,
        chunkIdx: c.chunkIdx,
        startSec: startSecByFp.get(c.fileFingerprint) ?? c.startSec ?? 0,
        score: c.score
      }))

    const hits = fuseWeMMTwoStageFileRrf({
      workspaceId: wsId,
      route4Hits,
      route5AllowedHits,
      k: WEMM_RRF_K,
      topK
    })

    return {
      hits,
      active_routes: [4, 5],
      degraded_single_route: false
    }
  }

  /**
   * 读路径 Stage 3 摘要权益门控（Pro -> Free 自动截断超限分段，不删库内摘要）
   */
  getStage3SummaryForRead(
    workspaceId: string | number,
    fileFingerprint: string,
    dao?: VideoAvEnhancementDao
  ): Stage3Summary | null {
    return readStage3SummaryForFile(this.db, workspaceId, fileFingerprint, dao)
  }

  /**
   * 段落级语义对齐（matchPassages）：为无字面命中的候选生成最契合段落摘要。
   * 失败/熔断时返回空映射，由调用方降级为语义首段摘要。
   */
  async alignPassages(
    keyword: string,
    items: OmniMatchPassagesItem[]
  ): Promise<Record<string, OmniPassageMatch>> {
    return alignPassagesImpl(this.getHost(), keyword, items)
  }

  get isVectorSearchOpen(): boolean {
    return this.vectorBreaker.isOpen
  }

  get isFastFsSearchOpen(): boolean {
    return this.fsBreaker.isOpen
  }

  // ---- 薄委派门面（保持内部方法名与测试可访问钩子 100% 兼容） ----

  private loadGrayZoneCandidateRichMetadata(
    fingerprints: readonly string[]
  ): Map<string, CandidateRichMetadata> {
    const out = new Map<string, CandidateRichMetadata>()
    if (fingerprints.length === 0) return out
    try {
      const placeholders = fingerprints.map(() => '?').join(', ')
      const rows = this.db
        .prepare(
          `SELECT file_fingerprint, description, tags FROM file_analysis WHERE file_fingerprint IN (${placeholders})`
        )
        .all(...fingerprints) as Array<{
        file_fingerprint: string
        description: string | null
        tags: string | null
      }>
      for (const r of rows) {
        let parsedTags: string[] | undefined
        if (r.tags) {
          const trimmed = r.tags.trim()
          if (trimmed.startsWith('[')) {
            try {
              const arr = JSON.parse(trimmed)
              if (Array.isArray(arr)) {
                parsedTags = arr
                  .map(v => (typeof v === 'string' ? v.trim() : ''))
                  .filter(Boolean)
                  .slice(0, 4)
              }
            } catch {
              // Fall back to delimiter split
            }
          }
          if (!parsedTags) {
            parsedTags = trimmed
              .split(/[,，、;；|]/)
              .map(s => s.trim())
              .filter(Boolean)
              .slice(0, 4)
          }
        }
        out.set(r.file_fingerprint, {
          summary: r.description?.trim() || undefined,
          tags: parsedTags && parsedTags.length > 0 ? parsedTags : undefined
        })
      }
    } catch {
      // 极简测试库可能不含 file_analysis 全部列，安全退化
    }
    return out
  }

  private buildRankedCandidates(opts: BuildRankedCandidatesOptions): {
    candidates: HybridRankedCandidate[]
    nameMap: Map<string, NameMapEntry>
  } {
    return buildRankedCandidatesImpl(this.getHost(), opts)
  }

  private buildUnanalyzedHits(opts: {
    fsResult: OmniSearchFsItem[] | null
    candidates: HybridRankedCandidate[]
    nameMap: Map<string, NameMapEntry>
    poolSize: number
  }): HybridUnanalyzedHit[] {
    return buildUnanalyzedHitsImpl(opts)
  }

  private async resolveEmbeddingTarget(): Promise<EmbeddingTarget> {
    return resolveEmbeddingTargetImpl()
  }

  private queryExactPhraseCandidates(
    identifiers: string[],
    whereClauses: string[],
    queryParams: any[],
    poolSize: number,
    enablePinyin = true
  ): string[] {
    return queryExactPhraseCandidatesImpl(
      this.db,
      identifiers,
      whereClauses,
      queryParams,
      poolSize,
      enablePinyin
    )
  }

  private resolveWorkspaceClipTextEnabled(workspaceId: number, fallback: boolean): boolean {
    return resolveWorkspaceClipTextEnabledImpl(this.db, workspaceId, fallback)
  }

  private resolveGlobalClipTextEnabled(fallback: boolean): boolean {
    return resolveGlobalClipTextEnabledImpl(this.db, fallback)
  }

  private resolveWorkspaceIdFromPath(workspaceDirectoryPath?: string): number | undefined {
    return resolveWorkspaceIdFromPathImpl(this.db, workspaceDirectoryPath)
  }

  private queryShortHanInvertedIndexCandidates(
    shortHanTokens: string[],
    workspaceId: number,
    poolSize: number
  ): string[] | null {
    return queryShortHanInvertedIndexCandidatesImpl(this.db, shortHanTokens, workspaceId, poolSize)
  }

  private queryFtsCandidates(
    keyword: string,
    whereClauses: string[],
    queryParams: any[],
    poolSize: number,
    shortHanWorkspaceId?: number,
    enablePinyin = true
  ): string[] | null {
    return queryFtsCandidatesImpl(
      this.getHost(),
      keyword,
      whereClauses,
      queryParams,
      poolSize,
      shortHanWorkspaceId,
      enablePinyin
    )
  }

  private queryTagBTreeCandidates(
    tokens: string[],
    extraWhere: string,
    queryParams: any[],
    poolSize: number,
    resolvedAliasLocale?: string
  ): string[] {
    return queryTagBTreeCandidatesImpl(
      this.db,
      tokens,
      extraWhere,
      queryParams,
      poolSize,
      resolvedAliasLocale
    )
  }

  private async queryClipVectorCandidates(
    keyword: string,
    whereClauses: string[],
    queryParams: any[],
    poolSize: number,
    clipEnabledOverride?: boolean,
    thresholds?: ResolvedSearchThresholds,
    workspaceId?: number
  ): Promise<ClipCandidateHit[] | null> {
    return queryClipVectorCandidatesImpl(
      this.getHost(),
      keyword,
      whereClauses,
      queryParams,
      poolSize,
      clipEnabledOverride,
      thresholds,
      workspaceId
    )
  }

  private async queryVectorCandidates(
    keyword: string,
    queryEmbedding: number[] | undefined,
    whereClauses: string[],
    queryParams: any[],
    poolSize: number,
    thresholds: ResolvedSearchThresholds = resolveSearchThresholds(),
    workspaceId?: number
  ): Promise<VectorMatch[] | null> {
    return queryVectorCandidatesImpl(
      this.getHost(),
      keyword,
      queryEmbedding,
      whereClauses,
      queryParams,
      poolSize,
      thresholds,
      workspaceId
    )
  }

  private async queryFastFs(
    workspaceDirectoryPath: string,
    keyword: string,
    poolSize: number
  ): Promise<OmniSearchFsItem[] | null> {
    return queryFastFsImpl(this.getHost(), workspaceDirectoryPath, keyword, poolSize)
  }

  private filterMembersFromBase(
    fingerprints: string[],
    whereClauses: string[],
    queryParams: any[]
  ): Set<string> {
    return filterMembersFromBaseImpl(this.db, fingerprints, whereClauses, queryParams)
  }

  private queryNameMap(fileFingerprints: string[]): Map<string, NameMapEntry> {
    return queryNameMapImpl(this.db, fileFingerprints)
  }
}
