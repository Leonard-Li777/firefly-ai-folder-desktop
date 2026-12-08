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
  normalizeLogicalPath
} from '@firefly/shared'
import {
  PathCosineService,
  buildDirectoryPrompt,
  type CalculateFilePathsCosineRequest,
  type CalculateFilePathsCosineResponse,
  type FileMetaItem,
  type MediaDomainKey
} from '@firefly/core-engine'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { buildPresetDirectoryConceptCodesMap } from '../../config/local-workflow-source'
import { databaseService } from '../database/database-service'
import { normalizeSupportedLocale } from '../database/database'
import { OmniService } from '../system/omni-service'
import { omniClient, resolveQueryEncoderFilter } from '../../services/omni-client'
import { canonicalTextService } from '../analysis-queue-service/canonical-text-service'
import {
  FileSemanticRepresentationService,
  fileSemanticRepresentationService
} from './file-semantic-representation-service'
import { isGemmaMrlDim, resolveGemmaDim } from '../../utils/embedding-dim'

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
   * 执行端到端预设目录向量匹配编排
   */
  public async execute(
    request: CalculateFilePathsCosineRequest & { force?: boolean },
    onProgress?: (currentStep: number, totalSteps: number, message: string) => void
  ): Promise<CalculateFilePathsCosineResponse> {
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

    const paths = request.paths || request.candidatePaths || []
    const injectedFileVectors: Record<number, number[]> = request.injectedFileVectors
      ? { ...request.injectedFileVectors }
      : {}
    const injectedPathVectors: Record<string, number[]> = request.injectedPathVectors
      ? { ...request.injectedPathVectors }
      : {}
    const injectedFileMeta: Record<number, FileMetaItem> = request.injectedFileMeta
      ? { ...request.injectedFileMeta }
      : {}

    const db = this.getDb()
    const semanticService = this.createSemanticService(db)

    // 阶段 1：全量 fileIds 轻量单次查库（严禁 JOIN file_contents 大 BLOB）
    let fpByFileId = new Map<number, string>()
    if (db && request.fileIds && request.fileIds.length > 0) {
      const loaded = semanticService.batchLoadFileMetaAndFingerprints(request.fileIds, currentLang)
      fpByFileId = loaded.fpByFileId
      for (const [fIdStr, meta] of Object.entries(loaded.metaByFileId)) {
        const fId = Number(fIdStr)
        if (!injectedFileMeta[fId]) {
          injectedFileMeta[fId] = meta
        }
      }
    }

    // 物化预置模板受控概念锚点并合并至 templateKeywordsMap（#162 Pivot-Option A）
    // 提升至 Stage 2 try 外，确保 Stage 2 降级与 Stage 4 Factor 2 computeTagScore 均能消费物化词
    const effectiveTemplateKeywordsMap = this.materializePresetTemplateKeywords(
      db,
      currentLang,
      paths,
      request.templateKeywordsMap
    )

    // 阶段 2：双有界 LRU + 分批 64 动态超时向量补齐
    try {
      const omni = this.getOmni()

      // 2.1 目录路径向量（先查 pathVectorCache，未命中分批 64 动态超时调用 batchEmbedText）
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
      }

      // 2.2 文件向量（先按 fp:profile:dim 查 fileVectorCache，仅未命中走只读 getSemanticEvidences）
      const missedFileIds: number[] = []
      for (const fId of request.fileIds) {
        if (injectedFileVectors[fId]) continue
        const fp = fpByFileId.get(fId)
        if (fp) {
          const cached = this.fileVectorCache.get(`${fp}:${activeProfile}:${activeDim}`)
          if (cached && cached.length === activeDim) {
            injectedFileVectors[fId] = cached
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
          onProgress
        })
        for (const ev of evidences) {
          if (ev.vector && (ev.vector.length === activeDim || isTestEnvironment())) {
            injectedFileVectors[ev.fileId] = ev.vector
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

    // 阶段 3：增量整理目录质心融合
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

    // 阶段 4：权威受控码双语介质词典物化 + 核心余弦打分
    const domainKeywordsByMedia =
      request.domainKeywordsByMedia ?? this.buildBilingualMediaDomainKeywords(db, currentLang)

    const cosineProfileHint =
      activeProfile === 'gemma_unified' ? `gemma_${activeDim}` : 'classic_light'

    const response = this.getCosineService().calculateFilePathsCosine({
      ...request,
      templateKeywordsMap: effectiveTemplateKeywordsMap,
      aiProfile: cosineProfileHint as any,
      injectedFileVectors,
      injectedPathVectors,
      injectedFileMeta,
      domainKeywordsByMedia
    })
    response.activeProfile = activeProfile
    response.activeDim = activeDim

    if (response.diagnostics) {
      response.diagnostics.centroidFusedPaths = centroidFusedPaths
    }

    return response
  }
}

export const organizeVectorMatchOrchestrator = new OrganizeVectorMatchOrchestrator()
