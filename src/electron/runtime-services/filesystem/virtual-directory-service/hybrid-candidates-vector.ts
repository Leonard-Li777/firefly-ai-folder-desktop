/**
 * 混合检索向量与 CLIP 候选召回模块（Vector & CLIP Candidates）
 * apps/desktop/src/electron/runtime-services/filesystem/virtual-directory-service/hybrid-candidates-vector.ts
 *
 * 自 HybridSearchArbiter.ts 物理拆出：
 * - 嵌入档位解析（resolveEmbeddingTarget）
 * - 段落级语义对齐（alignPassages）
 * - 工作区/全域 CLIP 文本通道开关仲裁（resolveWorkspaceClipTextEnabled / resolveGlobalClipTextEnabled）
 * - CLIP 文本塔第 5 路候选召回（queryClipVectorCandidates）
 * - 通用向量与视频时序切片召回（queryVectorCandidates）
 * - 物理镜头时序合并器（mergeContinuousShotIntervals）与实体清洗（cleanSearchQueryEntities）
 *
 * 核心不变量：编码器与 encoderFilter 白名单严格同源（classic→[0,1]、gemma→[4]）；严禁走 /api/text/analyze。
 */

import type Database from 'better-sqlite3'
import { LogCategory, logger } from '@firefly/shared'
import {
  omniClient,
  resolveQueryEncoderFilter,
  type OmniMatchPassagesItem,
  type OmniPassageMatch
} from '../../../services/omni-client'
import { omniService } from '../../system/omni-service'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { normalizeGemmaMrlDim } from '../../../utils/embedding-dim'
import { userTierService } from '../../user-tier/user-tier-service'
import { getEditionPolicy } from '../../../../shared/edition'
import {
  MIN_CLIP_VECTOR_SCORE,
  resolveSearchThresholds,
  type ResolvedSearchThresholds,
  CLIP_TEXT_EMBED_DIM,
  CLIP_TEXT_TIMEOUT_COLD_MS,
  CLIP_TEXT_TIMEOUT_WARM_MS,
  ENCODER_FILTER_CHINESE_CLIP,
  ENCODER_FILTER_MOBILE_CLIP
} from './hybrid-search-constants'
import { evaluateClipTextHealthGate, getClipTextWarmEpoch } from './clip-gate'
import { evaluateClipChannelPrecondition, cleanClipTextQuery } from './channel-gate'
import type {
  ClipCandidateHit,
  EmbeddingTarget,
  HybridSearchHost,
  MergedShotInterval,
  VectorMatch,
  VideoChunkCandidateInterval
} from './hybrid-search-host'

/**
 * 纯粹的物理镜头时序合并器 (Ticket 04: 防雪球上限 + 动态追踪 + 前摇计算)
 */
export function mergeContinuousShotIntervals(
  intervals: VideoChunkCandidateInterval[],
  maxMergedSpanSec: number = 20.0
): MergedShotInterval[] {
  if (!intervals || intervals.length === 0) return []

  const valid = intervals.filter(i => Number.isFinite(i.startSec) && Number.isFinite(i.endSec))
  if (valid.length === 0) return []

  const sorted = [...valid].sort((a, b) => a.startSec - b.startSec || a.chunkIndex - b.chunkIndex)
  const groups: VideoChunkCandidateInterval[][] = []
  let currentGroup: VideoChunkCandidateInterval[] = []
  let currentMaxEnd = -Infinity

  for (const curr of sorted) {
    if (currentGroup.length === 0) {
      currentGroup.push(curr)
      currentMaxEnd = curr.endSec
    } else {
      const currentStart = currentGroup[0].startSec
      const potentialMaxEnd = Math.max(currentMaxEnd, curr.endSec)
      const potentialSpan = potentialMaxEnd - currentStart

      // 使用组内动态最大结束时间 currentMaxEnd 进行邻接判定，彻底免疫短切片穿插跳脱
      if (curr.startSec <= currentMaxEnd + 3.0 && potentialSpan <= maxMergedSpanSec) {
        currentGroup.push(curr)
        currentMaxEnd = potentialMaxEnd
      } else {
        groups.push(currentGroup)
        currentGroup = [curr]
        currentMaxEnd = curr.endSec
      }
    }
  }
  if (currentGroup.length > 0) {
    groups.push(currentGroup)
  }

  return groups.map(group => {
    // 选出该合并组内得分最高的切片作为主峰值切片
    const bestChunk = group.reduce(
      (best, c) => (c.similarity > best.similarity ? c : best),
      group[0]
    )
    const startSec = group[0].startSec
    const endSec = Math.max(...group.map(c => c.endSec))
    const rawRepPts = bestChunk.repPtsSec ?? bestChunk.startSec
    // 强制 clamp 代表帧在当前镜头区间内
    const repPtsSec = Math.min(endSec, Math.max(startSec, rawRepPts))

    // 计算跳轴动作前摇，双向闭区间防御
    const duration = endSec - startSec
    const targetSeek = duration <= 5.0 ? startSec : Math.max(startSec, repPtsSec - 1.5)
    const seekSec = Math.min(endSec, targetSeek)

    return {
      chunkIndex: bestChunk.chunkIndex,
      startSec,
      endSec,
      repPtsSec,
      seekSec,
      similarity: bestChunk.similarity
    }
  })
}

/**
 * 剥离常见数量词与冠词前缀（如 "一辆", "两只", "三部", "几个", "一张", "一段", "一个", "a ", "the " 等），
 * 提取纯净核心实体概念，避免量词与冠词分散多模态多语言分词器对核心实体的注意力权重。
 */
export function cleanSearchQueryEntities(text: string): string {
  if (!text) return text
  // 1. 中文常见数词+量词前缀剥离
  const quantifierRegex =
    /^[一两三四五六七八九十几]+[个只辆张部条架顶本套根群首座栋双把台副所顶间支件块面扇道头匹段幅尾]\s*/
  let cleaned = text.replace(quantifierRegex, '').trim()
  // 2. 国际化英文常见冠词/数词前缀剥离 (a, an, the, one)
  cleaned = cleaned.replace(/^(?:a|an|the|one)\s+/i, '').trim()
  return cleaned || text
}

/**
 * 解析当前生效的嵌入档位与目标维度（检索/段落对齐链路的唯一口径）：
 * classic_light → bekko-a8m 384d；gemma_unified → EmbeddingGemma 文本塔 MRL 维度（256/512/768，
 * 非法配置回退 512）。所有查询侧编码（向量路、段落对齐）必须经此方法取档位，
 * 严禁各自硬编码 bekko——否则 gemma 档位下会再次加载 bekko-a8m 且产出跨空间向量。
 */
export async function resolveEmbeddingTarget(): Promise<EmbeddingTarget> {
  const raw = await omniService.getEmbeddingProfile()
  const isGemma = typeof raw === 'string' && raw.toLowerCase().includes('gemma')
  if (!isGemma) {
    return { profile: 'classic_light', dim: 384 }
  }
  const configured = ConfigOrchestrator.getInstance().getValue<number>('EMBEDDING_MRL_DIMENSION')
  return { profile: 'gemma_unified', dim: normalizeGemmaMrlDim(configured) }
}

/**
 * 段落级语义对齐（matchPassages）：为无字面命中的候选生成最契合段落摘要。
 * 失败/熔断时返回空映射，由调用方降级为语义首段摘要。
 */
export async function alignPassages(
  host: HybridSearchHost,
  keyword: string,
  items: OmniMatchPassagesItem[]
): Promise<Record<string, OmniPassageMatch>> {
  if (!items.length) return {}
  if (!host.networkSignals) return {}
  if (host.vectorBreaker.isOpen) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      `[HybridSearchArbiter] 向量通道熔断中，跳过段落语义对齐 (items=${items.length})，降级为语义首段摘要`
    )
    return {}
  }
  try {
    // 段落对齐编码器必须跟随当前嵌入档位：gemma_unified 下由 Omni 端 EmbeddingGemma
    // 文本塔编码（与库内 gemma 槽位同空间），严禁沿用 bekko-a8m——否则每次检索都会
    // 额外加载 384d 旧模型，且余弦相似度跨空间无意义。
    // fail-fast：不重试（retries=0），3s 超时预算 + 2.5s 服务端预算，超时直接降级首段摘要；
    // 故意不触发 vectorBreaker.recordFailure()，避免非关键摘要对齐超时连带熔断核心向量召回。
    const { profile, dim } = await host.resolveEmbeddingTarget()
    const resp = await omniClient.matchPassages(keyword, items, {
      profile,
      dim,
      timeoutMs: 3000,
      retries: 0,
      budgetMs: 2500
    })
    if (!resp || resp.error || !Array.isArray(resp.matches)) {
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[HybridSearchArbiter] 段落语义对齐超时或响应异常 (items=${items.length}, profile=${profile}, error=${resp?.error ?? 'null'})，降级为语义首段摘要`
      )
      return {}
    }
    const map: Record<string, OmniPassageMatch> = {}
    for (const m of resp.matches) {
      if (m && m.fileFingerprint) map[m.fileFingerprint] = m
    }
    return map
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 段落语义对齐失败，降级为语义首段摘要:',
      msg
    )
    return {}
  }
}

/**
 * 解析单个工作区的 clipTextEnabled（工作区覆盖优先：overrides > baseAIConfig；缺省回退全局）。
 * 直读 workspaces.workspace_config，避免跨服务异步依赖与循环 import。
 */
export function resolveWorkspaceClipTextEnabled(
  db: Database.Database,
  workspaceId: number,
  fallback: boolean
): boolean {
  try {
    const row = db
      .prepare('SELECT workspace_config FROM workspaces WHERE workspace_id = ? LIMIT 1')
      .get(workspaceId) as { workspace_config?: string | null } | undefined
    if (!row || !row.workspace_config) return fallback
    const cfg = JSON.parse(row.workspace_config)
    const value = cfg?.overrides?.clipTextEnabled ?? cfg?.baseAIConfig?.clipTextEnabled
    return typeof value === 'boolean' ? value : fallback
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearch] 读取工作区 clipTextEnabled 失败，回退全局:',
      err
    )
    return fallback
  }
}

/**
 * 全域搜索（无目标工作区）clipTextEnabled 仲裁：
 * 仅当所有已就绪工作区均显式关闭时才跳过 CLIP 路；任一启用（或未配置工作区按默认启用）则执行。
 * 结果再按所属工作区范围过滤。
 */
export function resolveGlobalClipTextEnabled(db: Database.Database, fallback: boolean): boolean {
  try {
    const rows = db.prepare('SELECT workspace_config FROM workspaces').all() as Array<{
      workspace_config?: string | null
    }>
    const ready = rows.filter(r => r.workspace_config != null)
    if (ready.length === 0) return fallback
    for (const row of ready) {
      let cfg: any
      try {
        cfg = JSON.parse(row.workspace_config as string)
      } catch (parseErr) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearch] 解析工作区 workspace_config 失败，保守按启用 CLIP 处理:',
          parseErr
        )
        return true
      }
      if (cfg?.status && cfg.status !== 'ready') continue
      const value = cfg?.overrides?.clipTextEnabled ?? cfg?.baseAIConfig?.clipTextEnabled
      if (value !== false) return true
    }
    return false
  } catch (err) {
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearch] 全域 clipTextEnabled 仲裁失败，回退全局:',
      err
    )
    return fallback
  }
}

/**
 * 工单 12：CLIP 文本塔第 5 路候选（文字 query → 文本塔向量 → 512 视觉槽检索）。
 *
 * 返回 null 表示熔断/失败，空数组表示「门禁未通过」或「无命中」——
 * 二者对调用方语义不同（前者计入 failures，后者只是本路为空）。
 *
 * 全链路硬约束：
 * - 门禁不通过时**零请求**（不编码、不检索），既有四路结果与延迟完全不变；
 * - 检索白名单固定 `[2]`（ChineseCLIP），**不做 desktop 后过滤**，
 *   阈值随请求下推给引擎，由引擎在 truncate(top_k) 之前剪枝；
 * - 视频切片指纹（`fp:cN`）一律丢弃：v1 不检索视频切片；
 * - 429 `busy` 不计熔断失败、不清空热态时间戳。
 *
 * `encoderId` 留痕（R4-5，ADR-0054）：`[2]` 是写入时的身份标签，引擎侧下发/过滤的 `encoderId`
 * 为硬编码常量，**不能反向证明当前写入向量真由 Chinese-CLIP 产生**；真实防护是
 * `health.imageEncoder === 'chinese_clip'` 门禁（门禁不通过则零请求）。不要再加字段解析。
 */
export async function queryClipVectorCandidates(
  host: HybridSearchHost,
  keyword: string,
  whereClauses: string[],
  queryParams: any[],
  poolSize: number,
  clipEnabledOverride?: boolean,
  thresholds?: ResolvedSearchThresholds,
  workspaceId?: number
): Promise<ClipCandidateHit[] | null> {
  if (host.clipBreaker.isOpen) {
    // AC：所有跳过都必须留痕。熔断跳过属真实故障态（不是「能力未启用」），用 warn 而非 debug，
    // 否则用户只会看到「搜不到图」而日志里毫无线索。
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] CLIP 文本通道熔断中，本轮跳过第 5 路'
    )
    return null
  }
  if (!host.networkSignals) return []
  try {
    // ---- 门禁（六种不满足场景一律零请求）----
    const orchestrator = ConfigOrchestrator.getInstance()
    const profile = await omniService.getEmbeddingProfile()
    const enabled =
      clipEnabledOverride ?? orchestrator.getValue<boolean>('AI_CLIP_TEXT_SEARCH_ENABLED') ?? true
    const lang = orchestrator.getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'

    // 第一段：零成本前置。**必须在探活之前**——档位/开关/语言不满足时连 /health 都不该发。
    const pre = evaluateClipChannelPrecondition({ profile, enabled, lang })
    if (!pre.run) {
      logger.debug(
        LogCategory.VIRTUAL_DIRECTORY,
        `[HybridSearchArbiter] CLIP 文本通道跳过 (reason=${pre.reason})`
      )
      return []
    }

    // 第二段：探活（5 分钟缓存，单飞）。只有前置通过才会走到这里。
    const health = await omniClient.getClipTextHealth({ lang })
    const healthGate = evaluateClipTextHealthGate(health, lang)
    if (!healthGate.run) {
      // 走到这里说明「档位/开关/语言都要求第 5 路」，却因文本塔不可用而跳过 —— 这是真实的能力缺失，
      // 必须 warn（而前置三条属稳态配置差异，用 debug 以免把最热的检索路径刷成告警风暴）。
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[HybridSearchArbiter] CLIP 文本通道跳过 (reason=${healthGate.reason})`
      )
      return []
    }

    // ---- query 清洗（独立于 Bekko 路）----
    const text = cleanClipTextQuery(keyword)
    if (!text) return []

    // ---- 冷/热态超时预算 ----
    // 冷态 = 从未成功编码，或距上次成功超过 300s（模型可能已被看门狗释放）。
    // 预算按态取值，与响应里的 `coldStart` 无关：后者只做埋点，不参与判定。
    const warm = host.isClipWarm()
    const warmBudgetMs =
      orchestrator.getValue<number>('AI_CLIP_TEXT_TIMEOUT_WARM_MS') || CLIP_TEXT_TIMEOUT_WARM_MS
    const coldBudgetMs =
      orchestrator.getValue<number>('AI_CLIP_TEXT_TIMEOUT_COLD_MS') || CLIP_TEXT_TIMEOUT_COLD_MS
    const budget = warm ? warmBudgetMs : coldBudgetMs

    // 发起前捕获纪元：若飞行中出现 Omni 重启（`invalidateClipTextWarmState()`），
    // 旧进程已发出的 200 响应返回后不得把「新进程尚处于冷加载」误判为热态。
    const reqEpoch = getClipTextWarmEpoch()
    const encoded = await omniClient.embedClipText(text, { lang, timeoutMs: budget })
    if (!encoded.ok) {
      // 429 busy：引擎并发饱和，既不算失败也不清空热态——下一轮很可能直接成功
      if (encoded.status === 429 || encoded.error === 'busy') {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearchArbiter] CLIP 文本编码 busy(429)，本轮跳过第 5 路（不计熔断）'
        )
        return []
      }
      host.clipBreaker.recordFailure()
      // 超时 / 503 / 传输错误：热态失效，下次回到 6000ms 冷态预算
      host.resetClipWarmState()
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[HybridSearchArbiter] CLIP 文本编码失败 (error=${encoded.error}, status=${encoded.status ?? '-'})，本轮跳过第 5 路`
      )
      return null
    }
    if (!encoded.vector || encoded.vector.length === 0) {
      host.clipBreaker.recordFailure()
      host.resetClipWarmState()
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[HybridSearchArbiter] CLIP 文本编码返回空向量，本轮跳过第 5 路'
      )
      return null
    }
    // 维度必须与 512 视觉槽一致：维度错位的向量送进引擎只会得到 400 或静默零命中，
    // 两种都会表现为「搜不到图」而日志里没有线索，故在此显式拦截并留痕。
    if (encoded.vector.length !== CLIP_TEXT_EMBED_DIM) {
      host.clipBreaker.recordFailure()
      host.resetClipWarmState()
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[HybridSearchArbiter] CLIP 文本向量维度异常（期望 ${CLIP_TEXT_EMBED_DIM}，实得 ${encoded.vector.length}），` +
          `本轮跳过第 5 路`
      )
      return null
    }
    // 编码成功 ⇒ 文本塔进入热态（刷新热态时间戳）。
    // 但熔断计数必须等**检索也成功**才清零：若在此处 recordSuccess，而检索恒失败，
    // 序列会变成 success(0)→failure(1)→success(0)→failure(1)，consecutiveFailures
    // 永远到不了阈值 3，「编码恒成功 + 检索恒失败」时熔断永不打开。
    // 写入**请求发起时**的纪元（而非现读）：参见上方 reqEpoch 的竞态说明
    host.markClipEncodeSuccess(reqEpoch, Date.now())

    // ---- 检索：按语言与实际编码器出处分派 [2] (ChineseCLIP) 或 [3] (MobileCLIP) ----
    const isZh = lang.toLowerCase().startsWith('zh')
    const activeEncoderFilter =
      encoded.encoderId === 3 || (!isZh && encoded.encoderId !== 2)
        ? [...ENCODER_FILTER_MOBILE_CLIP]
        : [...ENCODER_FILTER_CHINESE_CLIP]

    // 必须透传冷/热态预算且禁用重试：`request()` 缺省是 8s × 3 次，
    // 一旦沿用，phase2 会被单条 CLIP 链路拖到 25s 量级，与 800ms 热态契约冲突。
    const resp = await omniClient.searchVectors(encoded.vector, poolSize, {
      encoderFilter: activeEncoderFilter,
      threshold: thresholds?.clipVector ?? MIN_CLIP_VECTOR_SCORE,
      ...(workspaceId != null ? { workspaceId } : {}),
      timeoutMs: budget,
      retries: 0
    })
    if (!resp || !Array.isArray(resp.matches)) {
      // 检索失败与文本塔冷热无关：不计入 lastClipSuccessAt，只计入本路熔断
      host.clipBreaker.recordFailure()
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        '[HybridSearchArbiter] CLIP 文本向量检索失败，本轮跳过第 5 路'
      )
      return null
    }
    // 编码 + 检索都成功，才算本路一次完整成功（重置熔断计数与退避代数）
    host.clipBreaker.recordSuccess()
    if (resp.matches.length === 0) return []

    // ---- 切片排除 + 基础条件交集 ----
    const chunkPattern = /^(.+):c(\d+)$/
    const plainMatches = resp.matches.filter(m => !chunkPattern.test(m.fileFingerprint))
    if (plainMatches.length === 0) return []
    const allowed = host.filterMembersFromBase(
      plainMatches.map(m => m.fileFingerprint),
      whereClauses,
      queryParams
    )
    const byFp = new Map<string, number>()
    for (const m of plainMatches) {
      if (!allowed.has(m.fileFingerprint)) continue
      const prev = byFp.get(m.fileFingerprint)
      if (prev === undefined || m.score > prev) byFp.set(m.fileFingerprint, m.score)
    }
    if (byFp.size === 0) return []

    return Array.from(byFp.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, poolSize)
      .map(([fileFingerprint, score], idx) => ({ fileFingerprint, rank: idx + 1, score }))
  } catch (err: unknown) {
    host.clipBreaker.recordFailure()
    host.resetClipWarmState()
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] CLIP 第 5 路异常，降级: ',
      msg
    )
    return null
  }
}

/** 向量候选（分析Text→embedding→searchVectors→基础过滤），返回 null 表示失败或熔断 */
export async function queryVectorCandidates(
  host: HybridSearchHost,
  keyword: string,
  queryEmbedding: number[] | undefined,
  whereClauses: string[],
  queryParams: any[],
  poolSize: number,
  thresholds: ResolvedSearchThresholds = resolveSearchThresholds(),
  workspaceId?: number
): Promise<VectorMatch[] | null> {
  if (host.vectorBreaker.isOpen) return null
  if (!host.networkSignals) return []
  try {
    // 档位只解析一次并复用：查询向量编码器与 encoder 白名单必须同源，
    // 否则「按 gemma 编码、按 classic 过滤」会让向量路恒定空召回。
    const target = await host.resolveEmbeddingTarget()
    let embedding = queryEmbedding
    if (!embedding || embedding.length === 0) {
      // 正排索引架构下纯拼音查询已在路由层跳过本路（拼音串无语义），此处只处理原生查询
      const textToAnalyze = keyword
      const cleanKeyword = cleanSearchQueryEntities(textToAnalyze)
      // 剥离中文修饰助词（如 "红色的跑车" -> "红色跑车"），使自然语言描述与视觉向量特征空间紧密对齐；
      // 彻底剔除脱离模型实际输入分布的人工提示词前缀 (如 'task: search result | query: ')，
      // 杜绝 28 字节通用英文 ASCII 提示词暴力稀释核心语义，根除所有车辆查询均千篇一律收敛至同一噪点切片 (如 03:24) 的严重偏置。
      const normalizedQuery = cleanKeyword
        .replace(/(?<=[\u4e00-\u9fa5]{2,})[的之得地](?=[\u4e00-\u9fa5]{2,})/g, '')
        .trim()
      // 查询向量必须由**当前嵌入档位的文本塔**产出（双档位契约，embeddinggemma 规格 §2.1）：
      // classic_light → bekko-a8m 384d；gemma_unified → EmbeddingGemma 文本塔 MRL 256/512/768d。
      // 历史上这里走 omniService.analyzeText（/api/text/analyze 的 OmniTextEngine 恒加载
      // bekko-a8m，gemma 档位也只是事后覆盖向量），导致「已选 gemma_unified 却仍在加载
      // bekko-a8m」且查询向量与 gemma 槽位不同空间；改走档位感知的 batch-embed-text 通道，
      // gemma 档位全程不触碰 bekko。
      const { profile, dim } = target
      const encodeQuery = async (text: string): Promise<number[] | undefined> => {
        try {
          const resp = await omniService.batchEmbedText([text], {
            profile,
            dim,
            timeoutMs: 10000
          })
          const vec = resp?.vectors?.[0]
          return vec && vec.length > 0 ? vec : undefined
        } catch (error) {
          // 编码失败由外层统一记熔断；此处显式告警并中止本次尝试（与 analyzeText 返回 null 的旧行为一致）
          logger.warn(LogCategory.VIRTUAL_DIRECTORY, '[HybridSearch] 查询向量编码失败:', {
            profile,
            dim,
            error
          })
          return undefined
        }
      }
      embedding = await encodeQuery(normalizedQuery)
      if (!embedding && normalizedQuery !== cleanKeyword) {
        embedding = await encodeQuery(cleanKeyword)
      }
      if (!embedding && cleanKeyword !== textToAnalyze) {
        embedding = await encodeQuery(textToAnalyze)
      }
    }
    if (!embedding || embedding.length === 0) {
      host.vectorBreaker.recordFailure()
      return null
    }
    // 查询白名单必须显式给出（无「缺省不过滤」兜底）：
    // classic_light 384 槽 → [0, 1]（Bekko + v2 旧记录过渡）；gemma_unified 各 MRL 槽 → [4]。
    // 工单 07：门限同步下推给 Omni 端（AC7 双闸第一道）。引擎在 truncate(top_k) 之前
    // 先按 threshold 剪枝，66 条 .lnk 负样本在最坏情况下也不会跨网络进入候选池；
    // 桌面侧 L712 的 MIN_GENERIC_VECTOR_SCORE 过滤是第二道闸，两者必须同源同值。
    const resp = await omniClient.searchVectors(embedding, poolSize, {
      encoderFilter: resolveQueryEncoderFilter(target.profile),
      threshold: thresholds.omniVectorPushdown,
      ...(workspaceId != null ? { workspaceId } : {})
    })
    if (!resp || !Array.isArray(resp.matches)) {
      host.vectorBreaker.recordFailure()
      return null
    }
    if (resp.matches.length === 0) {
      // 空结果属于正常意图（如向量库尚无条目），不视为端点故障
      host.vectorBreaker.recordSuccess()
      return []
    }
    host.vectorBreaker.recordSuccess()

    // 1. 解析切片格式（视频切片 `${parentFp}:c${chunkIndex}` 或正文文本切片 `${parentFp}:tc${chunkIndex}`），
    // 提取父文件指纹并向基础条件做交集过滤
    const chunkPattern = /^(.+):(tc|c)(\d+)$/
    const parsedMatches: Array<{
      rawFp: string
      parentFp: string
      chunkType?: 'video' | 'text'
      chunkIndex?: number
      score: number
    }> = resp.matches.map(m => {
      const match = m.fileFingerprint.match(chunkPattern)
      if (match) {
        return {
          rawFp: m.fileFingerprint,
          parentFp: match[1],
          chunkType: match[2] === 'tc' ? 'text' : 'video',
          chunkIndex: parseInt(match[3], 10),
          score: m.score
        }
      }
      return {
        rawFp: m.fileFingerprint,
        parentFp: m.fileFingerprint,
        score: m.score
      }
    })

    const uniqueParentFps = Array.from(new Set(parsedMatches.map(p => p.parentFp)))
    const allowed = host.filterMembersFromBase(uniqueParentFps, whereClauses, queryParams)

    // 2. 按 parentFp 聚合：严格隔离整文件/正文文本分 (wholeBestScore) 与视频时序切片 (chunks)，
    // 杜绝被切片门禁否决的视频切片分冒充父文件 vecScore 导致无切片“幽灵视频”召回
    interface ParentAgg {
      parentFp: string
      /** 仅非视频时序切片（整文件向量或 :tcN 正文文本切片）的最高相似度得分 */
      wholeBestScore?: number
      bestScore: number
      bestChunkIndex?: number
      bestChunkScore?: number
      chunks: Array<{ chunkIndex: number; score: number }>
      matchedChunks?: Array<{
        chunkIndex: number
        startSec: number
        endSec: number
        repPtsSec: number
        seekSec: number
        similarity: number
      }>
    }
    const parentAggMap = new Map<string, ParentAgg>()
    for (const m of parsedMatches) {
      if (!allowed.has(m.parentFp)) continue
      let existing = parentAggMap.get(m.parentFp)
      if (!existing) {
        existing = {
          parentFp: m.parentFp,
          bestScore: m.score,
          chunks: []
        }
        parentAggMap.set(m.parentFp, existing)
      }
      if (m.score > existing.bestScore) {
        existing.bestScore = m.score
      }
      // 仅视频时序切片才登记至 chunks 参与后续 file_video_chunks 元数据查询与跳转时间对齐；
      // 整文件向量与正文文本切片 (chunkType === 'text') 归入 wholeBestScore，作为无切片时的合法整文件语义兜底
      if (m.chunkIndex !== undefined && m.chunkType === 'video') {
        const found = existing.chunks.find(c => c.chunkIndex === m.chunkIndex)
        if (found) {
          if (m.score > found.score) found.score = m.score
        } else {
          existing.chunks.push({ chunkIndex: m.chunkIndex, score: m.score })
        }
      } else {
        if (existing.wholeBestScore === undefined || m.score > existing.wholeBestScore) {
          existing.wholeBestScore = m.score
        }
      }
    }

    if (parentAggMap.size === 0) {
      return []
    }

    // 1. 预先批量查询所有命中切片视频的 file_video_chunks 元数据（获取各切片起止时间）
    const parentsWithAnyChunks = Array.from(parentAggMap.values()).filter(p => p.chunks.length > 0)
    const chunkTimingMap = new Map<
      string,
      { startSec: number; endSec: number; repPtsSec: number }
    >()
    const maxChunkIndexMap = new Map<string, number>()

    if (parentsWithAnyChunks.length > 0) {
      try {
        const placeholders = parentsWithAnyChunks.map(() => '?').join(',')
        // [Issue 04 Step 3 / Spec §3.3] 视频权益时限额下推到 SQL 层并去除冗余 meta 列：
        // WHERE file_fingerprint IN (...) AND start_sec < videoLimitSec，
        // 100% 命中 5 列覆盖索引 idx_fvc_fp_start，实现零回表与零 JSON.parse。
        const userLimits = userTierService.getCachedData()?.computed_limits
        const rawVideoLimitSec =
          typeof userLimits?.video_max_duration_seconds === 'number'
            ? userLimits.video_max_duration_seconds
            : 300
        const editionVideoCapSec = getEditionPolicy().getVideoAnalysisCapSec()
        const videoLimitSec =
          editionVideoCapSec !== null
            ? Math.min(rawVideoLimitSec, editionVideoCapSec)
            : rawVideoLimitSec
        const rows = host.db
          .prepare(
            `SELECT file_fingerprint, chunk_index, start_sec, end_sec, COALESCE(rep_pts_sec, start_sec) AS rep_pts_sec
             FROM file_video_chunks
             WHERE file_fingerprint IN (${placeholders}) AND start_sec < ?`
          )
          .all(...parentsWithAnyChunks.map(p => p.parentFp), videoLimitSec) as Array<{
          file_fingerprint: string
          chunk_index: number
          start_sec: number
          end_sec: number
          rep_pts_sec: number
        }>

        for (const r of rows) {
          const curMax = maxChunkIndexMap.get(r.file_fingerprint) ?? -1
          if (r.chunk_index > curMax) {
            maxChunkIndexMap.set(r.file_fingerprint, r.chunk_index)
          }
          chunkTimingMap.set(`${r.file_fingerprint}:c${r.chunk_index}`, {
            startSec: r.start_sec,
            endSec: r.end_sec,
            repPtsSec: Number(r.rep_pts_sec ?? r.start_sec)
          })
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[HybridSearchArbiter] 查询 file_video_chunks 失败: ',
          msg
        )
      }
    }

    // 2. 优选每个视频的跳轴切片并执行时序聚类（Temporal NMS）与多切片返回：
    // 恪守第一性原理：
    // - 绝对门禁：切片 score 必须达到 minChunkConfidence，杜绝未命中切片凭空捏造时间戳；
    // - 显著性门禁：切片得分高出全视频均值至少 minChunkProminence，证明为瞬态高光实体而非背景色偏；
    // - 时序聚类合并（Temporal NMS）：相邻或重叠片段（<= 3.0s 间隔）合并为单连续时段，保留波峰相似度；
    // - 离散时段保留：间隔较远的不同高光段（如同一视频中 1:41 与 2:09 均出现目标跑车）同时保留并返回给前端！
    const minChunkConfidence = thresholds.chunkConfidence
    const minChunkProminence = thresholds.chunkProminence

    for (const agg of parentAggMap.values()) {
      if (agg.chunks.length === 0) continue

      const meanScore = agg.chunks.reduce((acc, c) => acc + c.score, 0) / agg.chunks.length
      const maxScore = Math.max(...agg.chunks.map(c => c.score))
      const peakProminence = maxScore - meanScore

      // 核心门禁 1：若视频全片切片得分平铺（peakProminence < minChunkProminence），
      // 证明没有任何切片能够突出于全局背景基线，属于纯背景噪声，彻底阻断跳轴与切片下发！
      const hasSignificantPeak =
        minChunkProminence <= 0 ||
        (agg.chunks.length <= 2
          ? agg.chunks.length === 2
            ? peakProminence >= minChunkProminence
            : maxScore >= Math.max(minChunkConfidence, thresholds.genericVector ?? 0.52)
          : peakProminence >= minChunkProminence)

      // 高光波峰切片集合（用于甄别伴生背景噪声 vs 独立离散高光）
      const highPeakChunks = agg.chunks.filter(c => c.score >= maxScore - 0.02)

      const validChunks = hasSignificantPeak
        ? agg.chunks.filter(c => {
            if (c.score < minChunkConfidence) return false

            // 1. 本身即为高光核心或处于波峰容差内（收紧至 0.030，允许同镜头平滑过渡，阻断断崖）
            if (c.score >= maxScore - 0.03) return true

            // 2. 检查是否紧邻高光波峰（间距 <= 3.0s）
            const isAdjacentToHighPeak = highPeakChunks.some(peak => {
              const cTiming = chunkTimingMap.get(`${agg.parentFp}:c${c.chunkIndex}`)
              const pTiming = chunkTimingMap.get(`${agg.parentFp}:c${peak.chunkIndex}`)
              if (!cTiming || !pTiming) return false
              const gap = Math.max(
                0,
                Math.max(cTiming.startSec - pTiming.endSec, pTiming.startSec - cTiming.endSec)
              )
              return gap <= 3.0
            })

            // 若紧邻高光波峰但自身落差过大（已 < maxScore - 0.030），属于被波峰碾压的伴生背景，杜绝向波峰合并恶意拉皮高光区间
            if (isAdjacentToHighPeak) return false

            // 3. 远离高光波峰的独立时段（间隔 > 3.0s），只要自身突出于全片基线，作为独立高光段保留
            const prominence = c.score - meanScore
            return prominence >= minChunkProminence
          })
        : []

      // 提取带有效 timing 的候选区间
      const candidateIntervals: Array<VideoChunkCandidateInterval> = []

      for (const vc of validChunks) {
        const timing = chunkTimingMap.get(`${agg.parentFp}:c${vc.chunkIndex}`)
        if (timing) {
          candidateIntervals.push({
            chunkIndex: vc.chunkIndex,
            startSec: timing.startSec,
            endSec: timing.endSec,
            similarity: vc.score,
            repPtsSec: timing.repPtsSec
          })
        }
      }

      if (candidateIntervals.length > 0) {
        // =========================================================================
        // Phase 1：时序物理镜头连续合并 mergeContinuousShotIntervals (Ticket 04)
        // =========================================================================
        const mergedIntervals = mergeContinuousShotIntervals(candidateIntervals)

        // =========================================================================
        // Phase 2：Top-Peak 动态门禁与相似度降序重排 (高置信度核心镜头置顶)
        // =========================================================================
        const PEAK_MARGIN = 0.02 // 收紧至 0.020，杜绝与峰值相差过大的背景切片混入
        const minConfidence = minChunkConfidence

        // 找到当前视频合并后时段的最高峰值分
        const maxScore =
          mergedIntervals.length > 0 ? Math.max(...mergedIntervals.map(i => i.similarity)) : 0

        if (maxScore < minConfidence) {
          agg.matchedChunks = []
          agg.bestChunkIndex = undefined
          agg.bestChunkScore = undefined
          agg.bestScore = agg.wholeBestScore ?? 0
        } else {
          // 1. 双向时序区间间隙保护 (Interval Gap)，避免前序铺垫或后置飞驰镜头被误杀
          const filteredChunks = mergedIntervals.filter(chunk => {
            if (chunk.similarity < minConfidence) return false
            if (chunk.similarity >= maxScore - PEAK_MARGIN) return true

            const isAdjacentToPeak = mergedIntervals.some(peak => {
              if (peak.similarity < maxScore - PEAK_MARGIN) return false
              // 无向区间间隙：计算真实时间差值，前后均支持
              const gap = Math.max(
                0,
                Math.max(chunk.startSec - peak.endSec, peak.startSec - chunk.endSec)
              )
              return gap <= 3.0 // 收紧至 3.0s，只有紧邻高光波峰的同镜头延伸片段才予保全
            })
            if (isAdjacentToPeak) return true

            // 离散高光段保留（修复 Ticket 05 回归）：与所有峰值时段间隔 > 3.0s 的独立时段，
            // 是视频中另一处真实高光而非同镜头延伸（如同一视频 1:41 与 2:20 两处出现目标跑车），
            // 只要自身过绝对置信门禁（上方）与显著性门禁，就必须保留并返回前端，
            // 不因 PEAK_MARGIN 收紧至 0.020 被误杀——恪守上方「离散时段保留」设计承诺。
            return chunk.similarity - meanScore >= minChunkProminence
          })

          // 2. 最终输出结果严格按 similarity DESC 降序排列（分数并列时按时间先后升序），保证最高分片段排在最前
          filteredChunks.sort((a, b) => {
            const diff = b.similarity - a.similarity
            if (Math.abs(diff) > 0.0001) return diff
            return a.startSec - b.startSec
          })

          // 3. 严格区间与时序 NMS 抑制守卫：去重并抑制与更高分镜头重叠过大 (>= 4.0s) 的冗余次要帧
          const uniqueChunks: typeof filteredChunks = []
          for (const c of filteredChunks) {
            const hasHeavyOverlap = uniqueChunks.some(selected => {
              const overlapStart = Math.max(c.startSec, selected.startSec)
              const overlapEnd = Math.min(c.endSec, selected.endSec)
              const overlapLen = Math.max(0, overlapEnd - overlapStart)
              return (
                overlapLen >= 4.0 ||
                (Math.round(selected.startSec) === Math.round(c.startSec) &&
                  Math.round(selected.endSec) === Math.round(c.endSec)) ||
                (selected.startSec === c.startSec && selected.endSec === c.endSec)
              )
            })
            if (!hasHeavyOverlap) {
              uniqueChunks.push(c)
            }
            if (uniqueChunks.length >= 4) break // 单个视频最多保留 4 个最具代表性的高光镜头
          }

          agg.matchedChunks = uniqueChunks
          if (uniqueChunks.length > 0) {
            agg.bestChunkIndex = uniqueChunks[0].chunkIndex
            agg.bestChunkScore = uniqueChunks[0].similarity
            agg.bestScore = Math.max(agg.wholeBestScore ?? 0, uniqueChunks[0].similarity)
          } else {
            agg.bestChunkIndex = undefined
            agg.bestChunkScore = undefined
            agg.bestScore = agg.wholeBestScore ?? 0
          }
        }
      } else {
        // 降级兜底：若未匹配到 Timing 元数据（如单测 mock），保留 topChunk 索引与分数
        agg.chunks.sort((a, b) => b.score - a.score)
        const topChunk = agg.chunks[0]
        const prominence = topChunk.score - meanScore
        const isConfident = topChunk.score >= minChunkConfidence
        const isProminent =
          agg.chunks.length <= 2 || minChunkProminence <= 0 || prominence >= minChunkProminence

        if (hasSignificantPeak && isConfident && isProminent) {
          agg.bestChunkIndex = topChunk.chunkIndex
          agg.bestChunkScore = topChunk.score
        } else {
          agg.bestChunkIndex = undefined
          agg.bestChunkScore = undefined
          agg.bestScore = agg.wholeBestScore ?? 0
        }
      }
    }

    // 3. 组装 VectorMatch 输出（双轨归约不变量：无达标切片且无整文件/正文向量达标 -> 剔除幽灵视频）
    const resolvedMatches: Array<{
      fileFingerprint: string
      score: number
      matchedChunk?: VectorMatch['matchedChunk']
      matchedChunks?: VectorMatch['matchedChunks']
    }> = []

    for (const p of parentAggMap.values()) {
      let matchedChunk: VectorMatch['matchedChunk']
      const matchedChunks =
        p.matchedChunks && p.matchedChunks.length > 0 ? p.matchedChunks : undefined

      if (matchedChunks) {
        const top = matchedChunks[0]
        matchedChunk = {
          chunkIndex: top.chunkIndex,
          startSec: top.startSec,
          endSec: top.endSec,
          repPtsSec: top.repPtsSec,
          seekSec: top.seekSec,
          similarity: top.similarity
        }
      } else if (p.bestChunkIndex !== undefined) {
        const timing = chunkTimingMap.get(`${p.parentFp}:c${p.bestChunkIndex}`)
        if (timing) {
          const rawRepPts = timing.repPtsSec ?? timing.startSec
          const repPtsSec = Math.min(timing.endSec, Math.max(timing.startSec, rawRepPts))
          const duration = timing.endSec - timing.startSec
          const targetSeek =
            duration <= 5.0 ? timing.startSec : Math.max(timing.startSec, repPtsSec - 1.5)
          const seekSec = Math.min(timing.endSec, targetSeek)
          matchedChunk = {
            chunkIndex: p.bestChunkIndex,
            startSec: timing.startSec,
            endSec: timing.endSec,
            repPtsSec,
            seekSec,
            similarity: p.bestChunkScore ?? p.bestScore
          }
        }
      }

      const hasValidChunk = Boolean(matchedChunks || matchedChunk)
      if (hasValidChunk) {
        const chunkTopScore =
          matchedChunks?.[0]?.similarity ?? matchedChunk?.similarity ?? p.bestChunkScore ?? 0
        const effectiveScore = Math.max(p.wholeBestScore ?? 0, chunkTopScore)
        resolvedMatches.push({
          fileFingerprint: p.parentFp,
          score: effectiveScore,
          matchedChunk,
          matchedChunks
        })
      } else if (p.wholeBestScore !== undefined && p.wholeBestScore >= thresholds.genericVector) {
        resolvedMatches.push({
          fileFingerprint: p.parentFp,
          score: p.wholeBestScore
        })
      }
    }

    // 按有效得分降序重排并生成 1-based rank
    resolvedMatches.sort((a, b) => b.score - a.score)
    const out: VectorMatch[] = resolvedMatches.map((m, idx) => ({
      fileFingerprint: m.fileFingerprint,
      score: m.score,
      rank: idx + 1,
      matchedChunk: m.matchedChunk,
      matchedChunks: m.matchedChunks
    }))
    return out
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(
      LogCategory.VIRTUAL_DIRECTORY,
      '[HybridSearchArbiter] 向量检索失败，降级为 FTS+文件名: ',
      msg
    )
    return null
  }
}
