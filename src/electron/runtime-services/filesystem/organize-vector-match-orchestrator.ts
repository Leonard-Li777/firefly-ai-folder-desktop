import type Database from 'better-sqlite3'
import {
  LogCategory,
  logger,
  isTestEnvironment,
  SENTINEL_NAMES,
  concept,
  DIMENSION_CODES,
  CONTROLLED_CONCEPT_DETAILS,
  getCanonicalConceptName,
  normalizeLogicalPath,
  ORGANIZE_COSINE_CHUNK_SIZE
} from '@firefly/shared'
import {
  PathCosineService,
  buildDirectoryPrompt,
  type CalculateFilePathsCosineRequest,
  type CalculateFilePathsCosineResponse,
  type CompactPathCandidateTuple,
  type FileMetaItem,
  type FilePathScoreResult,
  type MediaDomainKey,
  type PathCandidateHit
} from '@firefly/core-engine'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { buildPresetDirectoryConceptCodesMap } from '../../config/local-workflow-source'
import { databaseService } from '../database/database-service'
import { normalizeSupportedLocale } from '../database/database'
import { OmniService } from '../system/omni-service'
import { omniClient, resolveQueryEncoderFilter } from '../../services/omni-client'
import { canonicalTextService } from '../analysis-queue-service/canonical-text-service'
import {
  CANONICAL_TEXT_NULL_HASH_SENTINEL,
  FileSemanticRepresentationService,
  fileSemanticRepresentationService
} from './file-semantic-representation-service'
import { isGemmaMrlDim, resolveGemmaDim } from '../../utils/embedding-dim'
import { resourceArbiter } from '../resource-arbiter'
import { getDecisionRuntimeSingleton } from '../ai/decision-runtime-singleton'
import {
  DECISION_ESCAPE_OPTION_KEY,
  type DecisionOptionSpec,
  type DecisionQuestion
} from '../ai/decision-runtime-port'
import { buildCanonicalFileCard } from '../ai/canonical-file-card'
import {
  UniversalDecisionRouter,
  type UniversalDecisionTask
} from '../ai/universal-decision-router'

export const DECISION_ORGANIZE_GRAY_TOP1_THRESHOLD = 0.78
export const DECISION_ORGANIZE_GRAY_MARGIN_THRESHOLD = 0.08
export const DECISION_ORGANIZE_MIN_CONFIDENCE = 0.6
export const DECISION_ORGANIZE_VETO_VECTOR_THRESHOLD = 0.72
export const DECISION_ORGANIZE_BATCH_SIZE = 12
export const DECISION_ORGANIZE_BATCH_TIMEOUT_MS = 1500
export const DECISION_ORGANIZE_TOTAL_BUDGET_MS = 4500
export const DECISION_ORGANIZE_MAX_CANDIDATES = 11

export interface DecisionOrganizeArbitrationOptions {
  grayTop1Threshold?: number
  grayMarginThreshold?: number
  minConfidence?: number
  vetoVectorThreshold?: number
  batchSize?: number
  batchTimeoutMs?: number
  totalBudgetMs?: number
  /** 可选最大灰区仲裁条目上限；默认不设 24 条硬顶，由 UniversalDecisionRouter 48KB/12条动态批控与总预算收敛 */
  maxItems?: number
  maxCandidates?: number
  /** 可选注入自定义 UniversalDecisionRouter（默认基于 decisionRuntime.cachingPort 构建） */
  router?: UniversalDecisionRouter
}

export interface DecisionOrganizeArbitrationStats {
  grayItems: number
  arbitrated: number
  flipped: number
  vetoed: number
  elapsedMs: number
}

function rejectOnDecisionAbort(signal: AbortSignal): {
  promise: Promise<never>
  cleanup: () => void
} {
  if (signal.aborted) {
    return {
      promise: Promise.reject(new Error('decision_batch_aborted')),
      cleanup: () => undefined
    }
  }
  let onAbort: (() => void) | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('decision_batch_aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  return {
    promise,
    cleanup: () => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort)
        onAbort = undefined
      }
    }
  }
}

/**
 * 工作流归类灰区决策仲裁：
 * 对通过硬排他门禁后的 Top-K 候选目录，识别低分或分差接近的灰区文件，
 * 按微批调用决策模型进行二次仲裁（选中采纳 / none_of_the_above 低分拒识 / 异常透明回退）。
 */
export async function arbitrateOrganizeGrayZoneWithDecision(
  fileIds: number[],
  results: Record<number, FilePathScoreResult>,
  matches: Record<number, PathCandidateHit[]>,
  fileMetaMap: Record<number, FileMetaItem>,
  options: DecisionOrganizeArbitrationOptions = {}
): Promise<DecisionOrganizeArbitrationStats> {
  const startMs = Date.now()
  const grayTop1Threshold = options.grayTop1Threshold ?? DECISION_ORGANIZE_GRAY_TOP1_THRESHOLD
  const grayMarginThreshold = options.grayMarginThreshold ?? DECISION_ORGANIZE_GRAY_MARGIN_THRESHOLD
  const minConfidence = options.minConfidence ?? DECISION_ORGANIZE_MIN_CONFIDENCE
  const vetoVectorThreshold = options.vetoVectorThreshold ?? DECISION_ORGANIZE_VETO_VECTOR_THRESHOLD
  const maxItems =
    typeof options.maxItems === 'number' &&
    Number.isFinite(options.maxItems) &&
    options.maxItems > 0
      ? Math.floor(options.maxItems)
      : Number.POSITIVE_INFINITY
  const batchSize = Math.max(
    1,
    Math.min(options.batchSize ?? DECISION_ORGANIZE_BATCH_SIZE, maxItems)
  )
  const totalBudgetMs = Math.max(1, options.totalBudgetMs ?? DECISION_ORGANIZE_TOTAL_BUDGET_MS)
  const batchTimeoutMs = Math.max(
    1,
    options.batchTimeoutMs ?? Math.min(DECISION_ORGANIZE_BATCH_TIMEOUT_MS, totalBudgetMs)
  )
  const maxCandidates = Math.max(2, options.maxCandidates ?? DECISION_ORGANIZE_MAX_CANDIDATES)

  interface GrayItem {
    fileId: number
    allHits: PathCandidateHit[]
    candidateHits: PathCandidateHit[]
    top1Score: number
  }

  const grayItems: GrayItem[] = []
  for (const fileId of fileIds) {
    const scoreRes = results[fileId]
    const allHits = (matches[fileId] ?? scoreRes?.candidates ?? []).filter(h => !h.isExcluded)
    if (allHits.length === 0) continue

    const leafHits = allHits.filter(h => h.isLeaf !== false)
    const pool = leafHits.length > 0 ? leafHits : allHits
    const top1Score = pool[0]?.score ?? 0
    const top2Score = pool.length >= 2 ? pool[1].score : 0
    const isGray =
      top1Score < grayTop1Threshold ||
      (pool.length >= 2 && top1Score - top2Score < grayMarginThreshold)

    if (isGray) {
      grayItems.push({
        fileId,
        allHits,
        candidateHits: pool.slice(0, maxCandidates),
        top1Score
      })
    }
    if (grayItems.length >= maxItems) break
  }

  if (grayItems.length === 0) {
    return { grayItems: 0, arbitrated: 0, flipped: 0, vetoed: 0, elapsedMs: Date.now() - startMs }
  }

  let router = options.router
  if (!router) {
    let decisionRuntime: ReturnType<typeof getDecisionRuntimeSingleton> | undefined
    let isReady = false
    try {
      decisionRuntime = getDecisionRuntimeSingleton()
      isReady = Boolean(decisionRuntime?.isReady())
      if (!isReady) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          '[DecisionOrganizeRoute] Decision runtime not ready; keeping vector results'
        )
      }
    } catch (err) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[DecisionOrganizeRoute] Decision runtime unavailable; keeping vector results: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    }

    if (!isReady || !decisionRuntime) {
      return {
        grayItems: grayItems.length,
        arbitrated: 0,
        flipped: 0,
        vetoed: 0,
        elapsedMs: Date.now() - startMs
      }
    }

    router = new UniversalDecisionRouter({
      port: decisionRuntime.cachingPort,
      maxBatchItems: batchSize
    })
  }

  let arbitrated = 0
  let flipped = 0
  let vetoed = 0

  for (let offset = 0; offset < grayItems.length; offset += batchSize) {
    const remainingBudgetMs = totalBudgetMs - (Date.now() - startMs)
    if (remainingBudgetMs <= 0) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[DecisionOrganizeRoute] Total budget (${totalBudgetMs}ms) exhausted at offset=${offset}; keeping completed batches and vector fallback for remaining`
      )
      break
    }

    const effectiveBatchTimeoutMs = Math.min(batchTimeoutMs, remainingBudgetMs)
    const chunk = grayItems.slice(offset, offset + batchSize)
    const optionMaps: Array<Map<string, PathCandidateHit>> = []
    const tasks: UniversalDecisionTask[] = []

    for (let idx = 0; idx < chunk.length; idx += 1) {
      const item = chunk[idx]
      const meta = fileMetaMap[item.fileId]
      const optionMap = new Map<string, PathCandidateHit>()
      const optionsSpec: DecisionOptionSpec[] = []

      for (let cIdx = 0; cIdx < item.candidateHits.length; cIdx += 1) {
        const hit = item.candidateHits[cIdx]
        const optKey = `opt_${cIdx}`
        optionMap.set(optKey, hit)
        optionsSpec.push({
          key: optKey,
          description: hit.path
        })
      }

      optionsSpec.push({
        key: DECISION_ESCAPE_OPTION_KEY,
        description: 'None of the candidate folders fit this file'
      })

      optionMaps.push(optionMap)
      const fileCard = buildCanonicalFileCard({
        fileId: item.fileId,
        rawName: meta?.rawName || meta?.smartName || `file_${item.fileId}`,
        smartName: meta?.smartName,
        extension: meta?.extension || '',
        fileGroup: meta?.fileGroup || '',
        fileCategory: meta?.fileGroup || 'other',
        tags: (meta?.tags || []).slice(0, 8),
        ancestorTagNames: [],
        tagCodes: [],
        codePaths: [],
        canonicalTextHash: CANONICAL_TEXT_NULL_HASH_SENTINEL,
        canonicalTextHashIsNull: true
      })
      const questionId = `q_${offset + idx}`
      const question: DecisionQuestion = {
        id: questionId,
        type: 'choice',
        instructions: `Select the best target folder path for file ${item.fileId}, or choose ${DECISION_ESCAPE_OPTION_KEY} if none fit.`,
        options: optionsSpec,
        // 仅当存在非剪枝硬截断时标记 candidateTruncated（候选池未超 maxCandidates 时为 false）
        candidateTruncated: item.allHits.length > item.candidateHits.length
      }
      tasks.push({
        taskId: `organize_${item.fileId}_${offset + idx}`,
        fileId: item.fileId,
        scenario: 'workflow_organize',
        fileCard,
        questions: [question]
      })
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), effectiveBatchTimeoutMs)
    timer.unref?.()
    const abortRace = rejectOnDecisionAbort(controller.signal)
    let routerResults: Awaited<ReturnType<UniversalDecisionRouter['evaluateBatch']>>
    try {
      routerResults = await Promise.race([
        router.evaluateBatch('workflow_organize', tasks, { signal: controller.signal }),
        abortRace.promise
      ])
    } catch (err) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        controller.signal.aborted
          ? `[DecisionOrganizeRoute] Batch offset=${offset} timed out after ${effectiveBatchTimeoutMs}ms; keeping completed batches and vector fallback for remaining`
          : `[DecisionOrganizeRoute] Batch offset=${offset} failed; keeping completed batches and vector fallback for remaining: ${
              err instanceof Error ? err.message : String(err)
            }`
      )
      break
    } finally {
      clearTimeout(timer)
      abortRace.cleanup()
    }

    if (controller.signal.aborted) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[DecisionOrganizeRoute] Batch offset=${offset} aborted after ${effectiveBatchTimeoutMs}ms; keeping completed batches and vector fallback for remaining`
      )
      break
    }

    for (let idx = 0; idx < chunk.length; idx += 1) {
      const item = chunk[idx]
      const task = tasks[idx]
      const itemRes = routerResults[idx]
      if (!itemRes || itemRes.tier === 'tier3_deterministic_fallback') {
        continue
      }
      const guarded = itemRes.guardedAnswers[task.questions[0].id]
      if (!guarded || !guarded.selectedId) continue

      const prevTopPath = item.allHits[0]?.path
      // applyDecisionGuards 对 none_of_the_above 逃生项单调降级为 abstain，需优先处理拒识分支
      if (
        guarded.selectedId === DECISION_ESCAPE_OPTION_KEY &&
        (guarded.route === 'abstain' || guarded.route === 'auto')
      ) {
        if (item.top1Score < vetoVectorThreshold) {
          matches[item.fileId] = []
          results[item.fileId] = {
            fileId: item.fileId,
            candidates: [],
            topScore: 0,
            isUnclassified: true
          }
          arbitrated += 1
          vetoed += 1
        }
        continue
      }

      if (guarded.route !== 'auto') continue

      const chosen = optionMaps[idx].get(guarded.selectedId)
      if (
        chosen &&
        Number.isFinite(guarded.baseProbability) &&
        guarded.baseProbability >= minConfidence
      ) {
        const reordered = [chosen, ...item.allHits.filter(h => h.path !== chosen.path)]
        matches[item.fileId] = reordered
        results[item.fileId] = {
          fileId: item.fileId,
          candidates: reordered,
          topScore: chosen.score,
          isUnclassified: false
        }
        arbitrated += 1
        if (chosen.path !== prevTopPath) {
          flipped += 1
        }
      }
    }
  }

  const elapsedMs = Date.now() - startMs
  logger.info(
    LogCategory.FILE_ORGANIZATION,
    `[DecisionOrganizeRoute] grayItems=${grayItems.length} arbitrated=${arbitrated} flipped=${flipped} vetoed=${vetoed} elapsedMs=${elapsedMs}`
  )
  return { grayItems: grayItems.length, arbitrated, flipped, vetoed, elapsedMs }
}

const FILE_VECTOR_LRU_LIMIT = 5000
const PATH_VECTOR_LRU_LIMIT = 1000
const EMBED_BATCH_SIZE = 64
const MAX_CENTROID_SAMPLES_PER_DIR = 30

/**
 * 简单有界 LRU 缓存（基于 JS Map 插入有序性，命中时刷新至尾部，超容淘汰队头）
 */
export class BoundedLruCache<K, V> {
  private readonly store = new Map<K, V>()

  constructor(private readonly maxSize: number) {}

  get size(): number {
    return this.store.size
  }

  get(key: K): V | undefined {
    const val = this.store.get(key)
    if (val === undefined) return undefined
    // 命中刷新至最近使用位置
    this.store.delete(key)
    this.store.set(key, val)
    return val
  }

  set(key: K, value: V): void {
    if (this.store.has(key)) {
      this.store.delete(key)
    } else if (this.store.size >= this.maxSize) {
      const oldestKey = this.store.keys().next().value
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey)
      }
    }
    this.store.set(key, value)
  }

  clear(): void {
    this.store.clear()
  }
}

/** 6 大标准介质对应的权威受控根概念码与细分维度码（编译期强类型，严禁私造伪码） */
const MEDIA_ROOT_CONCEPT_CODES: Record<MediaDomainKey, readonly string[]> = {
  image: [concept('图片'), DIMENSION_CODES.IMAGE_SUBDIVISION],
  video: [concept('视频'), DIMENSION_CODES.VIDEO_SEGMENTATION],
  audio: [concept('音频'), DIMENSION_CODES.AUDIO_SEGMENTATION],
  document: [concept('文档'), DIMENSION_CODES.DOCUMENT_SUBDIVISION],
  code: [concept('源代码'), DIMENSION_CODES.SOURCE_CODE_SEGMENTATION],
  archive: [concept('压缩包'), DIMENSION_CODES.COMPRESSED_PACKAGE_BREAKDOWN]
}

/** 从 CONTROLLED_CONCEPT_DETAILS 收集归属 6 大介质细分维度的受控子概念码 */
let cachedMediaConceptCodes: Record<MediaDomainKey, string[]> | null = null
function getAuthoritativeMediaConceptCodes(): Record<MediaDomainKey, string[]> {
  if (cachedMediaConceptCodes) return cachedMediaConceptCodes
  const result: Record<MediaDomainKey, Set<string>> = {
    image: new Set(MEDIA_ROOT_CONCEPT_CODES.image),
    video: new Set(MEDIA_ROOT_CONCEPT_CODES.video),
    audio: new Set(MEDIA_ROOT_CONCEPT_CODES.audio),
    document: new Set(MEDIA_ROOT_CONCEPT_CODES.document),
    code: new Set(MEDIA_ROOT_CONCEPT_CODES.code),
    archive: new Set(MEDIA_ROOT_CONCEPT_CODES.archive)
  }
  const subdimCodeToMedia: Array<[string, MediaDomainKey]> = [
    [DIMENSION_CODES.IMAGE_SUBDIVISION, 'image'],
    [DIMENSION_CODES.VIDEO_SEGMENTATION, 'video'],
    [DIMENSION_CODES.AUDIO_SEGMENTATION, 'audio'],
    [DIMENSION_CODES.DOCUMENT_SUBDIVISION, 'document'],
    [DIMENSION_CODES.SOURCE_CODE_SEGMENTATION, 'code'],
    [DIMENSION_CODES.COMPRESSED_PACKAGE_BREAKDOWN, 'archive']
  ]
  const subdimNameToMedia: Record<string, MediaDomainKey> = {}
  for (const [dimCode, media] of subdimCodeToMedia) {
    const dimName = getCanonicalConceptName(dimCode)
    if (dimName) {
      subdimNameToMedia[dimName] = media
    }
  }
  for (const detail of Object.values(CONTROLLED_CONCEPT_DETAILS)) {
    const parentName = detail.parentName
    if (parentName && detail.code && subdimNameToMedia[parentName]) {
      result[subdimNameToMedia[parentName]].add(detail.code)
    }
  }
  cachedMediaConceptCodes = {
    image: Array.from(result.image),
    video: Array.from(result.video),
    audio: Array.from(result.audio),
    document: Array.from(result.document),
    code: Array.from(result.code),
    archive: Array.from(result.archive)
  }
  return cachedMediaConceptCodes
}

/** 向量 L2 归一化；零向量返回 null */
function l2Normalize(vec: number[]): number[] | null {
  let normSq = 0
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i]
  }
  const norm = Math.sqrt(normSq)
  if (norm < 1e-12) return null
  return vec.map(v => v / norm)
}

export interface OrganizeVectorMatchDeps {
  getDb?: () => Database.Database | null | undefined
  getOmniService?: () => typeof OmniService.prototype
  getOmniClient?: () => typeof omniClient
  getConfig?: () => ConfigOrchestrator
  getCosineService?: () => PathCosineService
  createSemanticService?: (db: Database.Database) => FileSemanticRepresentationService
}

/** 流式分批余弦匹配结构化进度事件 */
export interface CosineStreamProgressEvent {
  taskId: string
  batchSeq: number
  phase: 'prepare' | 'matching'
  processedFiles: number
  totalFiles: number
}

/** 分批流式执行控制选项（向后兼容旧版 execute(request, onProgress) 调用） */
export interface OrganizeVectorMatchExecuteOptions {
  taskId?: string
  signal?: AbortSignal
  waitIfPaused?: () => Promise<void>
  onStreamProgress?: (progress: CosineStreamProgressEvent) => void
  onChunkResult?: (chunk: {
    batchSeq: number
    fileIds: number[]
    matches: Record<number, PathCandidateHit[]>
    results: Record<number, FilePathScoreResult>
  }) => void
  chunkSize?: number
  yieldIntervalFiles?: number
  yieldIntervalMs?: number
}

function yieldEventLoopTurn(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/**
 * 批量整理预设目录向量匹配编排服务
 *
 * 职责边界（从 virtual-directory.ts 拆出，遵守 >1500 行拆分红线）：
 * 1. 阶段 1：轻量批量拉取全量 fileIds 的 fileFingerprint 与 FileMetaItem（不碰 file_contents 大 BLOB）；
 * 2. 阶段 2：双有界 LRU（文件 5000 / 目录 1000，按 profile:dim 隔离）+ 分批 64 动态超时向量补齐；
 * 3. 阶段 3：增量整理按 vdirId 直查 virtual_directory_files 融合目录质心（0.60·V_text + 0.40·V_centroid）；
 * 4. 阶段 4：权威受控码双语（currentLang + en-US）物化介质词典并委托 PathCosineService 打分。
 */
export class OrganizeVectorMatchOrchestrator {
  public readonly fileVectorCache = new BoundedLruCache<string, number[]>(FILE_VECTOR_LRU_LIMIT)
  public readonly pathVectorCache = new BoundedLruCache<string, number[]>(PATH_VECTOR_LRU_LIMIT)
  private readonly mediaKeywordsCache = new Map<string, Partial<Record<MediaDomainKey, string[]>>>()

  constructor(private readonly deps: OrganizeVectorMatchDeps = {}) {}

  private getDb(): Database.Database | null | undefined {
    return this.deps.getDb ? this.deps.getDb() : databaseService.db
  }

  private getConfig(): ConfigOrchestrator {
    return this.deps.getConfig ? this.deps.getConfig() : ConfigOrchestrator.getInstance()
  }

  private getOmni(): typeof OmniService.prototype {
    return this.deps.getOmniService ? this.deps.getOmniService() : OmniService.getInstance()
  }

  private getOmniClient(): typeof omniClient {
    return this.deps.getOmniClient ? this.deps.getOmniClient() : omniClient
  }

  private getCosineService(): PathCosineService {
    return this.deps.getCosineService
      ? this.deps.getCosineService()
      : PathCosineService.getInstance()
  }

  private createSemanticService(
    db: Database.Database | null | undefined
  ): FileSemanticRepresentationService {
    if (db) {
      if (this.deps.createSemanticService) {
        return this.deps.createSemanticService(db)
      }
      return new FileSemanticRepresentationService({
        db,
        omniClient: this.getOmniClient(),
        omniService: this.getOmni() as any,
        canonicalTextService
      })
    }
    return fileSemanticRepresentationService
  }

  /**
   * 通过权威受控码批量物化双语（currentLang + en-US）6 大介质词典
   */
  public buildBilingualMediaDomainKeywords(
    db: Database.Database | null | undefined,
    locale: string
  ): Partial<Record<MediaDomainKey, string[]>> {
    const targetLocale = normalizeSupportedLocale(locale || 'zh-CN')
    const cached = this.mediaKeywordsCache.get(targetLocale)
    if (cached) return cached

    const codesByMedia = getAuthoritativeMediaConceptCodes()
    const codeToMedia = new Map<string, MediaDomainKey>()
    const allCodes: string[] = []
    for (const [media, codes] of Object.entries(codesByMedia) as Array<
      [MediaDomainKey, string[]]
    >) {
      for (const code of codes) {
        codeToMedia.set(code, media)
        allCodes.push(code)
      }
    }

    const keywordsByMedia: Record<MediaDomainKey, Set<string>> = {
      image: new Set(),
      video: new Set(),
      audio: new Set(),
      document: new Set(),
      code: new Set(),
      archive: new Set()
    }

    // 1. 优先从 SQLite tag_aliases 批量拉取 currentLang + en-US 多词形
    let loadedFromAliases = false
    if (db && allCodes.length > 0) {
      try {
        const hasTagAliases = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tag_aliases'").get()
        )
        if (hasTagAliases) {
          const locales = Array.from(new Set([targetLocale, 'en-US']))
          const rows = db
            .prepare(
              `SELECT tag_code, lemma FROM tag_aliases
               WHERE locale IN (SELECT value FROM json_each(?))
                 AND tag_code IN (SELECT value FROM json_each(?))`
            )
            .all(JSON.stringify(locales), JSON.stringify(allCodes)) as Array<{
            tag_code: string
            lemma: string | null
          }>
          for (const row of rows) {
            const media = codeToMedia.get(row.tag_code)
            const lemma = (row.lemma || '').trim()
            if (media && lemma) {
              keywordsByMedia[media].add(lemma)
              loadedFromAliases = true
            }
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[OrganizeVectorMatchOrchestrator] 查询 tag_aliases 构建介质词典失败: ${err?.message ?? err}`
        )
      }
    }

    // 2. 补充 AOT 规范展示名（兜底无 tag_aliases 表或轻量单测场景）
    for (const [media, codes] of Object.entries(codesByMedia) as Array<
      [MediaDomainKey, string[]]
    >) {
      for (const code of codes) {
        const canonical = getCanonicalConceptName(code)
        if (canonical) {
          keywordsByMedia[media].add(canonical)
        }
      }
    }

    const result: Partial<Record<MediaDomainKey, string[]>> = {
      image: Array.from(keywordsByMedia.image),
      video: Array.from(keywordsByMedia.video),
      audio: Array.from(keywordsByMedia.audio),
      document: Array.from(keywordsByMedia.document),
      code: Array.from(keywordsByMedia.code),
      archive: Array.from(keywordsByMedia.archive)
    }

    // 仅在有真实 DB 词形支撑时缓存，避免空 DB 早期初始化污染缓存
    if (loadedFromAliases) {
      this.mediaKeywordsCache.set(targetLocale, result)
    }
    return result
  }

  /**
   * 按当前语言将预置模板目录节点声明的受控概念码物化为关键词并合并至 templateKeywordsMap（#162 Pivot-Option A）。
   * - 优先查询 SQLite `tag_aliases` 中当前语言（targetLocale）的词形；
   * - 若无 DB 或未命中 `tag_aliases`，安全回退至 `getCanonicalConceptName(code)`；
   * - 与调用方显式传入的 `callerTemplateKeywordsMap` 去重合并，调用方关键词优先。
   */
  public materializePresetTemplateKeywords(
    db: Database.Database | null | undefined,
    locale: string,
    candidatePaths: string[],
    callerTemplateKeywordsMap?: Record<string, string[]>
  ): Record<string, string[]> {
    const merged: Record<string, string[]> = {}
    if (callerTemplateKeywordsMap) {
      for (const [k, v] of Object.entries(callerTemplateKeywordsMap)) {
        if (Array.isArray(v) && v.length > 0) {
          merged[k] = [...v]
        }
      }
    }
    if (!candidatePaths || candidatePaths.length === 0) {
      return merged
    }

    const presetCodesByNormPath = buildPresetDirectoryConceptCodesMap()
    const pathToCodes = new Map<string, string[]>()
    const allNeededCodes = new Set<string>()

    for (const p of candidatePaths) {
      const norm = normalizeLogicalPath(p)
      const codes = presetCodesByNormPath.get(norm)
      if (codes && codes.length > 0) {
        pathToCodes.set(p, codes)
        for (const c of codes) allNeededCodes.add(c)
      }
    }

    if (allNeededCodes.size === 0) {
      return merged
    }

    const targetLocale = normalizeSupportedLocale(locale || 'zh-CN')
    const codeToLemmas = new Map<string, Set<string>>()

    if (db) {
      try {
        const hasTagAliases = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tag_aliases'").get()
        )
        if (hasTagAliases) {
          const rows = db
            .prepare(
              `SELECT tag_code, lemma FROM tag_aliases
               WHERE locale = ?
                 AND tag_code IN (SELECT value FROM json_each(?))`
            )
            .all(targetLocale, JSON.stringify(Array.from(allNeededCodes))) as Array<{
            tag_code: string
            lemma: string | null
          }>
          for (const row of rows) {
            const lemma = (row.lemma || '').trim()
            if (!lemma) continue
            let set = codeToLemmas.get(row.tag_code)
            if (!set) {
              set = new Set<string>()
              codeToLemmas.set(row.tag_code, set)
            }
            set.add(lemma)
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[OrganizeVectorMatchOrchestrator] 查询 tag_aliases 物化预设目录受控概念失败: ${err?.message ?? err}`
        )
      }
    }

    for (const [rawPath, codes] of pathToCodes) {
      const dedup = new Set<string>(merged[rawPath] || [])
      for (const code of codes) {
        const aliases = codeToLemmas.get(code)
        if (aliases && aliases.size > 0) {
          for (const lemma of aliases) dedup.add(lemma)
        } else {
          const canonical = getCanonicalConceptName(code)
          if (canonical) dedup.add(canonical)
        }
      }
      if (dedup.size > 0) {
        merged[rawPath] = Array.from(dedup)
      }
    }

    return merged
  }

  /**
   * 增量整理目录质心融合：直查 virtual_directory_files（排 .keep 与未归类哨兵）
   */
  private async fuseExistingDirectoryCentroids(
    db: Database.Database | null | undefined,
    vdirId: number,
    paths: string[],
    injectedPathVectors: Record<string, number[]>,
    activeProfile: string,
    activeDim: number
  ): Promise<number> {
    if (!db || !vdirId || paths.length === 0) return 0

    let hasVdfTable = false
    try {
      hasVdfTable = Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='virtual_directory_files'"
          )
          .get()
      )
    } catch (err: any) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[OrganizeVectorMatchOrchestrator] 探测 virtual_directory_files 表失败，跳过质心融合: ${err?.message ?? err}`
      )
      return 0
    }
    if (!hasVdfTable) return 0

    // 构建规范化目录路径 -> 原始候选路径映射
    const normToOriginalPath = new Map<string, string>()
    for (const p of paths) {
      normToOriginalPath.set(normalizeLogicalPath(p), p)
    }

    const dirToFps = new Map<string, string[]>()
    try {
      const unclassifiedPrefix = `${SENTINEL_NAMES.UNCLASSIFIED}/%`
      const rows = db
        .prepare(
          `SELECT relative_path, file_fingerprint
           FROM virtual_directory_files
           WHERE virtual_directory_id = ?
             AND file_fingerprint IS NOT NULL
             AND relative_path NOT LIKE '%/.keep'
             AND relative_path != '.keep'
             AND relative_path NOT LIKE ?
             AND relative_path != ?`
        )
        .all(vdirId, unclassifiedPrefix, SENTINEL_NAMES.UNCLASSIFIED) as Array<{
        relative_path: string
        file_fingerprint: string
      }>

      for (const row of rows) {
        const normRel = normalizeLogicalPath(row.relative_path)
        const lastSlash = normRel.lastIndexOf('/')
        if (lastSlash <= 0) continue
        const dirNorm = normRel.slice(0, lastSlash)
        const originalPath = normToOriginalPath.get(dirNorm)
        if (!originalPath) continue

        let list = dirToFps.get(originalPath)
        if (!list) {
          list = []
          dirToFps.set(originalPath, list)
        }
        if (list.length < MAX_CENTROID_SAMPLES_PER_DIR && !list.includes(row.file_fingerprint)) {
          list.push(row.file_fingerprint)
        }
      }
    } catch (err: any) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[OrganizeVectorMatchOrchestrator] 查询历史归类文件用于质心融合失败: ${err?.message ?? err}`
      )
      return 0
    }

    if (dirToFps.size === 0) return 0

    // 收集需要拉取向量的历史指纹（先查 fileVectorCache，未命中走只读 zvec）
    const fpToVector = new Map<string, number[]>()
    const missingFps = new Set<string>()
    for (const fps of dirToFps.values()) {
      for (const fp of fps) {
        const cacheKey = `${fp}:${activeProfile}:${activeDim}`
        const cached = this.fileVectorCache.get(cacheKey)
        if (cached && cached.length === activeDim) {
          fpToVector.set(fp, cached)
        } else if (!fp.includes(':')) {
          missingFps.add(fp)
        }
      }
    }

    if (missingFps.size > 0) {
      const encoderWhitelist = new Set<number>(resolveQueryEncoderFilter(activeProfile))
      const fpArray = Array.from(missingFps)
      const CHUNK_SIZE = 200
      for (let i = 0; i < fpArray.length; i += CHUNK_SIZE) {
        const chunk = fpArray.slice(i, i + CHUNK_SIZE)
        try {
          const resp = await this.getOmniClient().getVectors(chunk, activeDim, 5000)
          if (resp && Array.isArray(resp.vectors)) {
            for (const item of resp.vectors) {
              if (!encoderWhitelist.has(item.encoderId)) continue
              if (!item.vector || item.vector.length !== activeDim) continue
              fpToVector.set(item.fileFingerprint, item.vector)
              this.fileVectorCache.set(
                `${item.fileFingerprint}:${activeProfile}:${activeDim}`,
                item.vector
              )
            }
          }
        } catch (err: any) {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[OrganizeVectorMatchOrchestrator] 质心融合拉取历史文件 zvec 向量异常: ${err?.message ?? err}`
          )
        }
      }
    }

    let centroidFusedPaths = 0
    for (const [dirPath, fps] of dirToFps.entries()) {
      const baseVec = injectedPathVectors[dirPath]
      if (!baseVec || baseVec.length !== activeDim) continue

      const validVecs: number[][] = []
      for (const fp of fps) {
        const v = fpToVector.get(fp)
        if (v && v.length === activeDim) {
          validVecs.push(v)
        }
      }
      if (validVecs.length < 2) continue

      const sum = new Array<number>(activeDim).fill(0)
      for (const v of validVecs) {
        for (let d = 0; d < activeDim; d++) {
          sum[d] += v[d]
        }
      }
      const centroid = l2Normalize(sum)
      if (!centroid) continue

      const baseNorm = l2Normalize(baseVec)
      if (!baseNorm) continue

      const fusedRaw = new Array<number>(activeDim)
      for (let d = 0; d < activeDim; d++) {
        fusedRaw[d] = 0.6 * baseNorm[d] + 0.4 * centroid[d]
      }
      const fused = l2Normalize(fusedRaw)
      if (fused) {
        injectedPathVectors[dirPath] = fused
        centroidFusedPaths++
      }
    }

    return centroidFusedPaths
  }

  /**
   * 执行端到端预设目录向量匹配编排（只读流式分批，严禁在本方法内写 SQLite）
   * Slice 2: 纳入 ResourceArbiter inproc_ram_burst (P2) 租约，单片 <= 30ms + 片边界响应 AbortSignal。
   */
  public async execute(
    request: CalculateFilePathsCosineRequest & { force?: boolean },
    onProgress?: (currentStep: number, totalSteps: number, message: string) => void,
    options?: OrganizeVectorMatchExecuteOptions
  ): Promise<CalculateFilePathsCosineResponse> {
    const fileCount = Array.isArray(request.fileIds) ? request.fileIds.length : 0
    const estimatedRamMb = Math.max(32, Math.ceil(fileCount * 0.08))
    const combinedController = new AbortController()
    const onExternalAbort = () => combinedController.abort(options?.signal?.reason ?? 'aborted')
    if (options?.signal?.aborted) combinedController.abort(options.signal.reason ?? 'aborted')
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true })

    const admission = await resourceArbiter.admit({
      callerId: 'organize_vector_match',
      priority: 'P2',
      targets: ['inproc_ram_burst'],
      targetModes: { inproc_ram_burst: 'cpu_ram' },
      targetDemands: { inproc_ram_burst: { ramMb: estimatedRamMb, vramMb: 0 } },
      executionProvider: 'cpu',
      cancelable: true,
      onPreempt: reason => combinedController.abort(reason)
    })
    if (!admission.admitted) {
      options?.signal?.removeEventListener('abort', onExternalAbort)
      throw new Error(`RESOURCE_ARBITER_REJECTED:${admission.reason}`)
    }
    const lease = admission.lease

    try {
      return await this.executeWithinLease(request, onProgress, {
        ...options,
        signal: combinedController.signal,
        yieldIntervalMs: Math.min(30, Math.max(1, options?.yieldIntervalMs ?? 30))
      })
    } finally {
      options?.signal?.removeEventListener('abort', onExternalAbort)
      await lease.release()
    }
  }

  private async executeWithinLease(
    request: CalculateFilePathsCosineRequest & { force?: boolean },
    onProgress?: (currentStep: number, totalSteps: number, message: string) => void,
    options?: OrganizeVectorMatchExecuteOptions
  ): Promise<CalculateFilePathsCosineResponse> {
    const startTime = Date.now()
    const taskId = options?.taskId || request.taskId || `cosine-${startTime}`
    const signal = options?.signal
    const waitIfPaused = options?.waitIfPaused
    const onStreamProgress = options?.onStreamProgress
    const chunkSize = Math.max(1, options?.chunkSize ?? ORGANIZE_COSINE_CHUNK_SIZE)
    const yieldIntervalFiles = Math.max(1, options?.yieldIntervalFiles ?? 64)
    const yieldIntervalMs = Math.min(30, Math.max(1, options?.yieldIntervalMs ?? 30))

    const allFileIds = Array.isArray(request.fileIds) ? request.fileIds : []
    const totalFiles = allFileIds.length
    let batchSeq = 0

    const emitProgress = (
      phase: 'prepare' | 'matching',
      processedFiles: number,
      legacyMessage: string
    ) => {
      batchSeq += 1
      onStreamProgress?.({
        taskId,
        batchSeq,
        phase,
        processedFiles,
        totalFiles
      })
      onProgress?.(processedFiles, totalFiles, legacyMessage)
    }

    const buildCancelledResponse = (
      processedFiles: number,
      activeProfile?: string,
      activeDim?: number
    ): CalculateFilePathsCosineResponse => {
      const base: CalculateFilePathsCosineResponse = {
        results: {},
        cancelled: true,
        processedFiles,
        totalFiles,
        floorThreshold: request.floorThreshold ?? 0.25,
        toleranceDelta: request.toleranceDelta ?? 0.05,
        maxCandidates: request.maxCandidates ?? 5,
        activeProfile,
        activeDim,
        durationMs: Date.now() - startTime
      }
      if (request.compact) {
        base.compact = true
        base.pathTable = []
        base.compactMatches = {}
      } else {
        base.matches = {}
      }
      return base
    }

    const config = this.getConfig()
    const rawProfile = config.getValue<string>('AI_EMBEDDING_PROFILE') || 'classic_light'
    const mrlDim = config.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512
    const currentLang = config.getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'

    const gemmaActive = request.aiProfile
      ? request.aiProfile.includes('gemma')
      : rawProfile === 'gemma_unified'
    if (gemmaActive && !isGemmaMrlDim(mrlDim)) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[OrganizeVectorMatchOrchestrator] EMBEDDING_MRL_DIMENSION=${mrlDim} 不是合法 MRL 槽位 (256/512/768)，已回退 512`
      )
    }

    let activeProfile: string
    let activeDim: number
    if (gemmaActive) {
      activeProfile = 'gemma_unified'
      activeDim = resolveGemmaDim(request.aiProfile || rawProfile, mrlDim)
    } else {
      activeProfile = 'classic_light'
      activeDim = 384
    }

    // Phase 0：准备目录路径向量、目录质心融合与双语介质词典
    if (signal?.aborted) {
      return buildCancelledResponse(0, activeProfile, activeDim)
    }
    if (waitIfPaused) {
      await waitIfPaused()
      if (signal?.aborted) {
        return buildCancelledResponse(0, activeProfile, activeDim)
      }
    }
    emitProgress('prepare', 0, 'prepare')

    const paths = request.paths || request.candidatePaths || []
    const baseInjectedFileVectors = request.injectedFileVectors || {}
    const injectedPathVectors: Record<string, number[]> = request.injectedPathVectors
      ? { ...request.injectedPathVectors }
      : {}
    const baseInjectedFileMeta = request.injectedFileMeta || {}

    const db = this.getDb()
    const semanticService = this.createSemanticService(db)

    // 物化预置模板受控概念锚点并合并至 templateKeywordsMap（#162 Pivot-Option A）
    // 提升至 Stage 2 try 外，确保 Stage 2 降级与 Stage 4 Factor 2 computeTagScore 均能消费物化词
    const effectiveTemplateKeywordsMap = this.materializePresetTemplateKeywords(
      db,
      currentLang,
      paths,
      request.templateKeywordsMap
    )

    // Phase 0.1：目录路径向量（先查 pathVectorCache，未命中分批 64 动态超时调用 batchEmbedText）
    try {
      const omni = this.getOmni()
      const missingPathPrompts: { path: string; prompt: string; cacheKey: string }[] = []
      for (const p of paths) {
        if (injectedPathVectors[p]) continue
        const prompt = buildDirectoryPrompt(
          p,
          request.identityName,
          effectiveTemplateKeywordsMap[p]
        )
        const cacheKey = `${activeProfile}:${activeDim}:${prompt}`
        const cached = this.pathVectorCache.get(cacheKey)
        if (cached && cached.length === activeDim) {
          injectedPathVectors[p] = cached
        } else {
          missingPathPrompts.push({ path: p, prompt, cacheKey })
        }
      }

      for (let i = 0; i < missingPathPrompts.length; i += EMBED_BATCH_SIZE) {
        if (signal?.aborted) {
          return buildCancelledResponse(0, activeProfile, activeDim)
        }
        if (waitIfPaused) {
          await waitIfPaused()
          if (signal?.aborted) {
            return buildCancelledResponse(0, activeProfile, activeDim)
          }
        }
        const slice = missingPathPrompts.slice(i, i + EMBED_BATCH_SIZE)
        const dynamicTimeoutMs = Math.min(30000, Math.max(8000, slice.length * 300))
        try {
          const resp = await omni.batchEmbedText(
            slice.map(item => item.prompt),
            { profile: activeProfile, dim: activeDim, timeoutMs: dynamicTimeoutMs }
          )
          if (resp && resp.vectors) {
            for (let idx = 0; idx < slice.length; idx++) {
              const vec = resp.vectors[idx]
              if (vec && (vec.length === activeDim || isTestEnvironment())) {
                injectedPathVectors[slice[idx].path] = vec
                this.pathVectorCache.set(slice[idx].cacheKey, vec)
              }
            }
          }
        } catch (pathErr: any) {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[OrganizeVectorMatchOrchestrator] 目录路径批量嵌入失败 (batchSize=${slice.length}, timeoutMs=${dynamicTimeoutMs}): ${pathErr?.message ?? pathErr}`
          )
        }
        await yieldEventLoopTurn()
      }
    } catch (err: any) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[OrganizeVectorMatchOrchestrator] 在线向量提取阶段异常，降级至规则打分: ${err?.message ?? err}`
      )
    }

    if (signal?.aborted) {
      return buildCancelledResponse(0, activeProfile, activeDim)
    }

    // Phase 0.2：增量整理目录质心融合
    let centroidFusedPaths = 0
    if (request.vdirId && paths.length > 0) {
      centroidFusedPaths = await this.fuseExistingDirectoryCentroids(
        db,
        request.vdirId,
        paths,
        injectedPathVectors,
        activeProfile,
        activeDim
      )
    }

    if (signal?.aborted) {
      return buildCancelledResponse(0, activeProfile, activeDim)
    }

    // Phase 0.3：权威受控码双语介质词典物化
    const domainKeywordsByMedia =
      request.domainKeywordsByMedia ?? this.buildBilingualMediaDomainKeywords(db, currentLang)

    const cosineProfileHint =
      activeProfile === 'gemma_unified' ? `gemma_${activeDim}` : 'classic_light'

    const cosineService = this.getCosineService()

    // 若无文件则直接跑一次空集打分并返回
    if (totalFiles === 0) {
      const emptyResp = cosineService.calculateFilePathsCosine({
        ...request,
        fileIds: [],
        templateKeywordsMap: effectiveTemplateKeywordsMap,
        aiProfile: cosineProfileHint as any,
        injectedFileVectors: {},
        injectedPathVectors,
        injectedFileMeta: {},
        domainKeywordsByMedia
      })
      emptyResp.activeProfile = activeProfile
      emptyResp.activeDim = activeDim
      emptyResp.processedFiles = 0
      emptyResp.totalFiles = 0
      if (emptyResp.diagnostics) {
        emptyResp.diagnostics.centroidFusedPaths = centroidFusedPaths
      }
      if (request.compact) {
        delete emptyResp.matches
        emptyResp.compact = true
        emptyResp.pathTable = []
        emptyResp.compactMatches = {}
      }
      return emptyResp
    }

    // Phase 1：按 chunkSize (1,000) 流式切片，片内每 64 文件或 30ms 微让步，保持 O(Chunk) 峰值内存
    const mergedResults: Record<number, FilePathScoreResult> = {}
    const mergedMatches: Record<number, PathCandidateHit[]> = {}
    const pathIndexMap = new Map<string, number>()
    const pathTable: string[] = []
    const compactMatches: Record<number, CompactPathCandidateTuple[]> = {}

    const getOrAddPathIndex = (p: string): number => {
      const existing = pathIndexMap.get(p)
      if (existing !== undefined) return existing
      const idx = pathTable.length
      pathTable.push(p)
      pathIndexMap.set(p, idx)
      return idx
    }

    let floorThreshold = request.floorThreshold ?? 0.25
    let toleranceDelta = request.toleranceDelta ?? 0.05
    let maxCandidates = request.maxCandidates ?? 5
    let totalVectorHitFiles = 0
    let totalFallbackRuleOnlyFiles = 0
    let totalLeafRoutedFiles = 0
    let totalParentFallbackFiles = 0
    let vectorHitPaths = 0
    let siblingCenteredPaths: number | undefined
    let processedFiles = 0

    for (let chunkStart = 0; chunkStart < totalFiles; chunkStart += chunkSize) {
      if (signal?.aborted) {
        return buildCancelledResponse(processedFiles, activeProfile, activeDim)
      }
      if (waitIfPaused) {
        await waitIfPaused()
        if (signal?.aborted) {
          return buildCancelledResponse(processedFiles, activeProfile, activeDim)
        }
      }

      const chunkFileIds = allFileIds.slice(chunkStart, chunkStart + chunkSize)
      const chunkFileMeta: Record<number, FileMetaItem> = {}
      const chunkFileVectors: Record<number, number[]> = {}
      let fpByFileId = new Map<number, string>()

      // 1.1 本片轻量查库（不碰 file_contents 大 BLOB）
      if (db && chunkFileIds.length > 0) {
        const loaded = semanticService.batchLoadFileMetaAndFingerprints(chunkFileIds, currentLang)
        fpByFileId = loaded.fpByFileId
        for (const [fIdStr, meta] of Object.entries(loaded.metaByFileId)) {
          const fId = Number(fIdStr)
          chunkFileMeta[fId] = baseInjectedFileMeta[fId] ?? meta
        }
      }
      for (const fId of chunkFileIds) {
        if (baseInjectedFileMeta[fId] && !chunkFileMeta[fId]) {
          chunkFileMeta[fId] = baseInjectedFileMeta[fId]
        }
      }

      // 1.2 本片文件向量（先查 fileVectorCache，未命中走只读 getSemanticEvidences）
      try {
        const missedFileIds: number[] = []
        for (const fId of chunkFileIds) {
          if (baseInjectedFileVectors[fId]) {
            chunkFileVectors[fId] = baseInjectedFileVectors[fId]
            continue
          }
          const fp = fpByFileId.get(fId)
          if (fp) {
            const cached = this.fileVectorCache.get(`${fp}:${activeProfile}:${activeDim}`)
            if (cached && cached.length === activeDim) {
              chunkFileVectors[fId] = cached
              continue
            }
          }
          missedFileIds.push(fId)
        }

        if (missedFileIds.length > 0) {
          const evidences = await semanticService.getSemanticEvidences(missedFileIds, {
            requireVector: true,
            readOnly: true,
            embeddingProfile: activeProfile,
            embeddingDim: activeDim,
            signal,
            onProgress
          })
          for (const ev of evidences) {
            if (ev.vector && (ev.vector.length === activeDim || isTestEnvironment())) {
              chunkFileVectors[ev.fileId] = ev.vector
              if (ev.fileFingerprint) {
                this.fileVectorCache.set(
                  `${ev.fileFingerprint}:${activeProfile}:${activeDim}`,
                  ev.vector
                )
              }
            }
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[OrganizeVectorMatchOrchestrator] 在线向量提取阶段异常，降级至规则打分: ${err?.message ?? err}`
        )
      }

      if (signal?.aborted) {
        return buildCancelledResponse(processedFiles, activeProfile, activeDim)
      }

      // 1.3 片内微让步打分（每 64 文件或 30ms 调用 yieldEventLoopTurn 并检查 signal.aborted）
      const chunkResults: Record<number, FilePathScoreResult> = {}
      const chunkMatches: Record<number, PathCandidateHit[]> = {}
      let lastYieldTime = Date.now()

      for (let subStart = 0; subStart < chunkFileIds.length; subStart += yieldIntervalFiles) {
        if (signal?.aborted) {
          return buildCancelledResponse(processedFiles, activeProfile, activeDim)
        }
        if (waitIfPaused) {
          await waitIfPaused()
          if (signal?.aborted) {
            return buildCancelledResponse(processedFiles, activeProfile, activeDim)
          }
        }

        const subIds = chunkFileIds.slice(subStart, subStart + yieldIntervalFiles)
        const subResp = cosineService.calculateFilePathsCosine({
          ...request,
          fileIds: subIds,
          templateKeywordsMap: effectiveTemplateKeywordsMap,
          aiProfile: cosineProfileHint as any,
          injectedFileVectors: chunkFileVectors,
          injectedPathVectors,
          injectedFileMeta: chunkFileMeta,
          domainKeywordsByMedia
        })

        floorThreshold = subResp.floorThreshold
        toleranceDelta = subResp.toleranceDelta
        maxCandidates = subResp.maxCandidates

        if (subResp.diagnostics) {
          totalVectorHitFiles += subResp.diagnostics.vectorHitFiles
          totalFallbackRuleOnlyFiles += subResp.diagnostics.fallbackRuleOnlyFiles
          totalLeafRoutedFiles += subResp.diagnostics.leafRoutedFiles
          totalParentFallbackFiles += subResp.diagnostics.parentFallbackFiles
          vectorHitPaths = subResp.diagnostics.vectorHitPaths
          if (subResp.diagnostics.siblingCenteredPaths !== undefined) {
            siblingCenteredPaths = subResp.diagnostics.siblingCenteredPaths
          }
        }

        for (const fId of subIds) {
          const res = subResp.results[fId]
          if (res) {
            mergedResults[fId] = res
            chunkResults[fId] = res
          }
          const hits = subResp.matches?.[fId] ?? []
          chunkMatches[fId] = hits
          if (request.compact) {
            compactMatches[fId] = hits.map(hit => [
              getOrAddPathIndex(hit.path),
              hit.score,
              hit.isLeaf ? 1 : 0
            ])
          } else {
            mergedMatches[fId] = hits
          }
        }

        processedFiles += subIds.length

        const now = Date.now()
        if (
          subStart + yieldIntervalFiles < chunkFileIds.length ||
          now - lastYieldTime >= yieldIntervalMs
        ) {
          await yieldEventLoopTurn()
          lastYieldTime = Date.now()
        }
      }

      if (!signal?.aborted) {
        await arbitrateOrganizeGrayZoneWithDecision(
          chunkFileIds,
          chunkResults,
          chunkMatches,
          chunkFileMeta
        )
        for (const fId of chunkFileIds) {
          const updatedRes = chunkResults[fId]
          if (updatedRes) {
            mergedResults[fId] = updatedRes
          }
          const updatedHits = chunkMatches[fId] ?? []
          if (request.compact) {
            compactMatches[fId] = updatedHits.map(hit => [
              getOrAddPathIndex(hit.path),
              hit.score,
              hit.isLeaf ? 1 : 0
            ])
          } else {
            mergedMatches[fId] = updatedHits
          }
        }
      }

      emitProgress('matching', processedFiles, `matching:${processedFiles}/${totalFiles}`)
      options?.onChunkResult?.({
        batchSeq,
        fileIds: chunkFileIds,
        matches: chunkMatches,
        results: chunkResults
      })
    }

    const finalResponse: CalculateFilePathsCosineResponse = {
      results: mergedResults,
      floorThreshold,
      toleranceDelta,
      maxCandidates,
      activeProfile,
      activeDim,
      processedFiles,
      totalFiles,
      durationMs: Date.now() - startTime,
      diagnostics: {
        totalFiles,
        vectorHitFiles: totalVectorHitFiles,
        fallbackRuleOnlyFiles: totalFallbackRuleOnlyFiles,
        totalPaths: paths.length,
        vectorHitPaths,
        centroidFusedPaths,
        leafRoutedFiles: totalLeafRoutedFiles,
        parentFallbackFiles: totalParentFallbackFiles,
        ...(siblingCenteredPaths !== undefined ? { siblingCenteredPaths } : {})
      }
    }

    if (request.compact) {
      // 紧凑协议：仅返回 pathTable + compactMatches，严格省略旧 matches 字段
      finalResponse.compact = true
      finalResponse.pathTable = pathTable
      finalResponse.compactMatches = compactMatches
    } else {
      finalResponse.matches = mergedMatches
    }

    return finalResponse
  }
}

export const organizeVectorMatchOrchestrator = new OrganizeVectorMatchOrchestrator()
