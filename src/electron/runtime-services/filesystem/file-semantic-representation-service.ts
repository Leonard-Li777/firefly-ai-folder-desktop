import Database from 'better-sqlite3'
import path from 'node:path'
import { t } from '@app/languages'
import {
  LogCategory,
  logger,
  DIMENSION_CODES,
  buildSemanticText,
  getCanonicalConceptName,
  isCandidateWordAdmissible,
  getFileCategory,
  isTestEnvironment,
  TOP_LEVEL_ROOT_CODES,
  type SemanticTagInput,
  type TagProvenanceGroup
} from '@firefly/shared'
import { databaseService } from '../database/database-service'
import { normalizeSupportedLocale } from '../database/database'
import {
  parseCreatedYear,
  inferQualityLevel,
  readableCodeSegment,
  isHashLikeCodeSegment,
  isRawTagCode
} from '../database/dao/canonical-dao'
import { omniClient, resolveQueryEncoderFilter } from '../../services/omni-client'
import { omniService } from '../system/omni-service'
import { canonicalTextService } from '../analysis-queue-service/canonical-text-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { decompressText } from '../../utils/text-compressor'
import { buildFilePrompt, type FileMetaItem } from '@firefly/core-engine'

/**
 * 文件的标准语义证据对象（供聚类、整理、检索等下游消费）
 */
export interface SemanticEvidence {
  fileId: number
  fileFingerprint: string
  displayName: string
  canonicalText: string
  rawCanonicalText?: string | null
  keywords: string[]
  /** V3 §3.2：从主题词池分离出的视觉/物理属性标签（主色调、画幅、画质、水印、景别等） */
  attributeKeywords?: string[]
  /** V3 §4.1：受控本体上位词链（近→远顺序，已按 DIMENSION_CODES 剔除根维度段） */
  hypernymPaths?: string[][]
  /** V3 §4.3：文件语言（来自 files.language） */
  language?: string | null
  /** V3 §4.3：主色调标签（严格限定 DIMENSION_CODES.MAIN_COLOR 维度，防误取画质/横竖屏等属性词） */
  color?: string | null
  /** V3 §4.3：地理位置标签（严格限定 DIMENSION_CODES.GEOGRAPHICAL_LOCATION 维度） */
  location?: string | null
  fileCategory?: string
  vector?: number[]
}

/**
 * 语义证据解析配置选项
 */
export interface ResolveEvidenceOptions {
  /** 是否必须包含向量（整理/聚类为 true，仅取文本为 false） */
  requireVector?: boolean
  /** 是否为纯读模式（如整理归类，严禁调用 solidify 回写 DB/zvec，未命中时批量内存 JIT） */
  readOnly?: boolean
  /** 指定编码档位与维度，缺省自动读取当前环境配置 */
  embeddingProfile?: string
  embeddingDim?: number
  /** 允许的超时时限 (ms)，超时触发安全保底 */
  timeoutMs?: number
  /** 内部数据库分批上限（防 SQLITE_MAX_VARIABLE_NUMBER 溢出，默认 500） */
  dbChunkSize?: number
  /** 向量读取分批上限（防 IPC / HTTP 413 超限，默认 200） */
  vectorChunkSize?: number
  /** 进度通知回调（用于推送提取特征向量批次进度） */
  onProgress?: (currentStep: number, totalSteps: number, message: string) => void
}

/**
 * 语义表示服务契约接口
 */
export interface IFileSemanticRepresentationService {
  getSemanticEvidences(
    fileIds: number[],
    options?: ResolveEvidenceOptions
  ): Promise<SemanticEvidence[]>

  resolveCanonicalVectors(fingerprints: string[], dim?: number): Promise<Map<string, number[]>>
}

/** 依赖注入容器接口（支持测试隔离） */
export interface FileSemanticRepresentationDeps {
  db?: Database.Database
  omniClient?: typeof omniClient
  omniService?: typeof omniService
  canonicalTextService?: typeof canonicalTextService
  configOrchestrator?: typeof ConfigOrchestrator
}

const SEMANTIC_TAG_GROUPS: ReadonlySet<string> = new Set(['fused', 'ai', 'user'])

/**
 * V3 §3.2：视觉/物理属性维度根码白名单。
 * 这些维度描述的是像素外观、拍摄构图或文件物理质量（如「白色」「高质量」「无水印」「横屏」），
 * 默认与主题词池分离，避免在未指定视觉整理意图时绑架默认主题聚类与目录命名。
 */
export const ATTRIBUTE_DIMENSION_ROOT_CODES: ReadonlySet<string> = new Set([
  DIMENSION_CODES.MAIN_COLOR,
  DIMENSION_CODES.FRAME,
  DIMENSION_CODES.IMAGE_QUALITY_LEVEL,
  DIMENSION_CODES.PHOTO_QUALITY,
  DIMENSION_CODES.DOCUMENT_QUALITY,
  DIMENSION_CODES.WATERMARK_LEVEL,
  DIMENSION_CODES.MOSAIC_CENSORSHIP_LEVEL,
  DIMENSION_CODES.SHOT_SIZE,
  DIMENSION_CODES.ILLUMINATION,
  DIMENSION_CODES.PERSPECTIVE,
  DIMENSION_CODES.LAYOUT,
  DIMENSION_CODES.TEXT_DENSITY,
  DIMENSION_CODES.NUMBER_OF_SUBJECTS
])

function isAttributeDimensionPath(codeSegs: string[], tagCode: string): boolean {
  if (codeSegs.length > 0 && ATTRIBUTE_DIMENSION_ROOT_CODES.has(codeSegs[0])) {
    return true
  }
  return ATTRIBUTE_DIMENSION_ROOT_CODES.has(tagCode)
}

/** V3 §4.1：全量受控维度根码集合，用于零中文比对剔除 code_path 根维度段 */
const ALL_DIMENSION_ROOT_CODES: ReadonlySet<string> = new Set(Object.values(DIMENSION_CODES))

function extractContentText(blobOrText: unknown): string {
  if (!blobOrText) return ''
  if (typeof blobOrText === 'string') return blobOrText
  if (Buffer.isBuffer(blobOrText)) {
    try {
      return decompressText(blobOrText)
    } catch {
      return blobOrText.toString('utf-8')
    }
  }
  return ''
}

export class FileSemanticRepresentationService implements IFileSemanticRepresentationService {
  constructor(private readonly deps: FileSemanticRepresentationDeps = {}) {}

  private getDb(): Database.Database {
    if (this.deps.db) return this.deps.db
    const db = databaseService.db
    if (!db) {
      throw new Error(
        '[FileSemanticRepresentationService] DB_NOT_INITIALIZED: Database not initialized'
      )
    }
    return db
  }

  private getOmniClient(): typeof omniClient {
    return this.deps.omniClient ?? omniClient
  }

  private getOmniService(): typeof omniService {
    return this.deps.omniService ?? omniService
  }

  private getCanonicalTextService(): typeof canonicalTextService {
    return this.deps.canonicalTextService ?? canonicalTextService
  }

  private getConfig(): ConfigOrchestrator {
    if (this.deps.configOrchestrator) {
      return this.deps.configOrchestrator.getInstance()
    }
    return ConfigOrchestrator.getInstance()
  }

  /**
   * 批量解析文件的完整语义证据与聚焦向量
   *
   * 1. 优先直读 files.canonical_text 与 zvec {fp} 主槽；
   * 2. 若缺失且文件已分析完成，统一委托 canonicalTextService.solidify(fp) 固化并回填主槽，
   *    严禁本服务私自调用 batchEmbedText 并裸写 zvec，防止双重事实源与并发覆写竞态；
   * 3. 在途防毒化保护：对尚未完成阶段二分析（is_analyzed = 0）的文件，严禁固化抢跑落库，仅使用内存会话级降级表示；
   * 4. 失败熔断保护：对 canonical_vector_state = 'failed' 的文件，执行退避并接入软熔断，禁止同步阻塞；
   * 5. visual_only 多模态兼容：无字图片在 Classic 档位下若缺 384d 向量，提供纯净名称作为 embeddingText 供 Omni 端内按需 JIT 编码，不污染 DB 终态。
   */
  async getSemanticEvidences(
    fileIds: number[],
    options?: ResolveEvidenceOptions
  ): Promise<SemanticEvidence[]> {
    if (!fileIds || fileIds.length === 0) {
      return []
    }

    const db = this.getDb()
    const config = this.getConfig()
    const profile =
      options?.embeddingProfile ||
      config.getValue<string>('AI_EMBEDDING_PROFILE') ||
      'classic_light'
    const isGemma = (profile || '').toLowerCase().includes('gemma')
    const activeProfile = isGemma ? 'gemma_unified' : 'classic_light'
    const configuredDim = config.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512
    const activeDim = options?.embeddingDim || (isGemma ? configuredDim : 384)
    const dbChunkSize = options?.dbChunkSize || 500
    const vectorChunkSize = options?.vectorChunkSize || 200
    const timeoutMs = options?.timeoutMs || 5000

    const uniqueFileIds = Array.from(new Set(fileIds))
    const rawFileRows: Array<{
      file_id: number
      file_fingerprint: string | null
      path: string
      name: string
      is_analyzed: number
      smart_name: string | null
      description: string | null
      canonical_text: string | null
      canonical_vector_state: string | null
      author?: string | null
      language?: string | null
      created_at?: string | number | null
      quality_score?: number | null
      content: Buffer | string | null
      ocr: Buffer | string | null
      asr: Buffer | string | null
      lrc: Buffer | string | null
    }> = []

    // 探测可选表与可选列是否存在（兼顾轻量单测与最小测试集）
    const hasContentsTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_contents'").get()
    )
    const hasTagsPrivate = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_tags_private'")
        .get()
    )
    const hasTagRelations = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_tag_relations'")
        .get()
    )
    const hasTagAliases = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tag_aliases'").get()
    )
    const filesCols = new Set(
      (db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>).map(c => c.name)
    )
    const wfCols = new Set(
      (db.prepare('PRAGMA table_info(workspace_files)').all() as Array<{ name: string }>).map(
        c => c.name
      )
    )
    const contentsCols = hasContentsTable
      ? new Set(
          (db.prepare('PRAGMA table_info(file_contents)').all() as Array<{ name: string }>).map(
            c => c.name
          )
        )
      : new Set<string>()
    const stateColExpr = filesCols.has('canonical_vector_state')
      ? 'f.canonical_vector_state'
      : 'NULL AS canonical_vector_state'
    const isAnalyzedColExpr = wfCols.has('is_analyzed') ? 'wf.is_analyzed' : '1 AS is_analyzed'
    const smartNameColExpr = filesCols.has('smart_name') ? 'f.smart_name' : 'NULL AS smart_name'
    const descColExpr = filesCols.has('description') ? 'f.description' : 'NULL AS description'
    const canonTextColExpr = filesCols.has('canonical_text')
      ? 'f.canonical_text'
      : 'NULL AS canonical_text'
    const authorColExpr = filesCols.has('author') ? 'f.author' : 'NULL AS author'
    const langColExpr = filesCols.has('language') ? 'f.language' : 'NULL AS language'
    const createdAtColExpr = filesCols.has('created_at') ? 'f.created_at' : 'NULL AS created_at'
    const qualityScoreColExpr = contentsCols.has('quality_score')
      ? 'fc.quality_score'
      : 'NULL AS quality_score'

    // 1. 批量读取物理文件与主库基础元数据（使用 json_each 单参数绑定）
    for (let i = 0; i < uniqueFileIds.length; i += dbChunkSize) {
      const chunk = uniqueFileIds.slice(i, i + dbChunkSize)
      try {
        const sql = `
          SELECT
            wf.id AS file_id,
            wf.file_fingerprint,
            wf.path,
            wf.name,
            ${isAnalyzedColExpr},
            ${smartNameColExpr},
            ${descColExpr},
            ${canonTextColExpr},
            ${stateColExpr},
            ${authorColExpr},
            ${langColExpr},
            ${createdAtColExpr},
            ${qualityScoreColExpr},
            ${
              hasContentsTable
                ? 'fc.content, fc.ocr, fc.asr, fc.lrc'
                : 'NULL AS content, NULL AS ocr, NULL AS asr, NULL AS lrc'
            }
          FROM workspace_files wf
          LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
          ${
            hasContentsTable
              ? 'LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint'
              : ''
          }
          WHERE wf.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
        `
        const rows = db.prepare(sql).all(JSON.stringify(chunk)) as any[]
        rawFileRows.push(...rows)
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[FileSemanticRepresentationService] 读取文件元数据分批失败: ${err?.message ?? err}`
        )
      }
    }

    // 2. 收集有效指纹并批量读取标签元数据
    const fps = Array.from(
      new Set(rawFileRows.map(r => r.file_fingerprint).filter((fp): fp is string => Boolean(fp)))
    )
    const fpToKeywords = new Map<string, string[]>()
    const fpToAttributeKeywords = new Map<string, string[]>()
    const fpToHypernymPaths = new Map<string, string[][]>()
    const fpToColor = new Map<string, string>()
    const fpToLocation = new Map<string, string>()
    const fpToStructuredTags = new Map<string, SemanticTagInput[]>()

    if (hasTagRelations) {
      const locale = normalizeSupportedLocale(
        config.getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
      )
      const hasTagPathsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tag_paths'").get()
      )
      for (let i = 0; i < fps.length; i += dbChunkSize) {
        const chunk = fps.slice(i, i + dbChunkSize)
        try {
          const sql = hasTagPathsTable
            ? hasTagsPrivate
              ? `
                SELECT
                  ftr.file_fingerprint,
                  ftr.tag_code,
                  ft.name AS private_tag_name,
                  tp.code_path,
                  ftr.tag_group
                FROM file_tag_relations ftr
                JOIN tag_paths tp ON tp.path_id = ftr.path_id
                LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
                WHERE ftr.file_fingerprint IN (SELECT value FROM json_each(?))
                ORDER BY ftr.file_fingerprint ASC, COALESCE(ftr.confidence, 0) DESC, ftr.tag_code ASC
              `
              : `
                SELECT
                  ftr.file_fingerprint,
                  ftr.tag_code,
                  NULL AS private_tag_name,
                  tp.code_path,
                  ftr.tag_group
                FROM file_tag_relations ftr
                JOIN tag_paths tp ON tp.path_id = ftr.path_id
                WHERE ftr.file_fingerprint IN (SELECT value FROM json_each(?))
                ORDER BY ftr.file_fingerprint ASC, COALESCE(ftr.confidence, 0) DESC, ftr.tag_code ASC
              `
            : `
              SELECT
                ftr.file_fingerprint,
                ftr.tag_code,
                NULL AS private_tag_name,
                NULL AS code_path,
                ftr.tag_group
              FROM file_tag_relations ftr
              WHERE ftr.file_fingerprint IN (SELECT value FROM json_each(?))
              ORDER BY ftr.file_fingerprint ASC, COALESCE(ftr.confidence, 0) DESC, ftr.tag_code ASC
            `
          const tagRows = db.prepare(sql).all(JSON.stringify(chunk)) as Array<{
            file_fingerprint: string
            tag_code: string
            private_tag_name: string | null
            code_path: string | null
            tag_group: string | null
          }>

          // 先汇总本批来自 file_tags_private 的已知可读名称，并对未命中 AOT 词表的受控码批量回查 tag_aliases
          const codeToName = new Map<string, string>()
          const unresolvedCodes = new Set<string>()
          for (const rel of tagRows) {
            if (!SEMANTIC_TAG_GROUPS.has(rel.tag_group || '')) continue
            if (
              rel.private_tag_name &&
              !isRawTagCode(rel.private_tag_name) &&
              !isHashLikeCodeSegment(rel.private_tag_name)
            ) {
              codeToName.set(rel.tag_code, rel.private_tag_name.trim())
            } else if (!getCanonicalConceptName(rel.tag_code)) {
              unresolvedCodes.add(rel.tag_code)
            }
            for (const seg of (rel.code_path || '').split('/').filter(Boolean)) {
              if (!getCanonicalConceptName(seg) && !codeToName.has(seg)) {
                unresolvedCodes.add(seg)
              }
            }
          }

          // 移除已被 file_tags_private 覆盖的 code 后，先批量回查 file_tags_private 解析祖先路径段名称
          for (const code of codeToName.keys()) {
            unresolvedCodes.delete(code)
          }

          if (hasTagsPrivate && unresolvedCodes.size > 0) {
            const codeArr = Array.from(unresolvedCodes)
            for (let j = 0; j < codeArr.length; j += dbChunkSize) {
              const codeChunk = codeArr.slice(j, j + dbChunkSize)
              try {
                const privateRows = db
                  .prepare(
                    `SELECT code, name FROM file_tags_private
                     WHERE code IN (SELECT value FROM json_each(?))`
                  )
                  .all(JSON.stringify(codeChunk)) as Array<{
                  code: string
                  name: string | null
                }>
                for (const p of privateRows) {
                  if (p.name && !isRawTagCode(p.name) && !isHashLikeCodeSegment(p.name)) {
                    codeToName.set(p.code, p.name.trim())
                    unresolvedCodes.delete(p.code)
                  }
                }
              } catch (privateErr: any) {
                logger.warn(
                  LogCategory.FILE_ORGANIZATION,
                  `[FileSemanticRepresentationService] 读取 file_tags_private 祖先标签名失败: ${privateErr?.message ?? privateErr}`
                )
              }
            }
          }

          if (hasTagAliases && unresolvedCodes.size > 0) {
            const codeArr = Array.from(unresolvedCodes)
            for (let j = 0; j < codeArr.length; j += dbChunkSize) {
              const codeChunk = codeArr.slice(j, j + dbChunkSize)
              try {
                const aliasRows = db
                  .prepare(
                    `SELECT tag_code, lemma FROM tag_aliases
                     WHERE locale = ? AND is_canonical = 1 AND tag_code IN (SELECT value FROM json_each(?))`
                  )
                  .all(locale, JSON.stringify(codeChunk)) as Array<{
                  tag_code: string
                  lemma: string | null
                }>
                for (const a of aliasRows) {
                  if (a.lemma && !isRawTagCode(a.lemma) && !isHashLikeCodeSegment(a.lemma)) {
                    codeToName.set(a.tag_code, a.lemma.trim())
                  }
                }
              } catch (aliasErr: any) {
                logger.warn(
                  LogCategory.FILE_ORGANIZATION,
                  `[FileSemanticRepresentationService] 批量回查 tag_aliases 失败: ${aliasErr?.message ?? aliasErr}`
                )
              }
            }
          }

          const resolveSegmentName = (seg: string): string => {
            const resolved =
              getCanonicalConceptName(seg) || codeToName.get(seg) || readableCodeSegment(seg)
            if (!resolved || isRawTagCode(resolved) || isHashLikeCodeSegment(resolved)) {
              return ''
            }
            return resolved
          }

          for (const rel of tagRows) {
            const group = rel.tag_group || ''
            if (!SEMANTIC_TAG_GROUPS.has(group)) {
              continue
            }

            let kwList = fpToKeywords.get(rel.file_fingerprint)
            if (!kwList) {
              kwList = []
              fpToKeywords.set(rel.file_fingerprint, kwList)
            }

            let attrKwList = fpToAttributeKeywords.get(rel.file_fingerprint)
            if (!attrKwList) {
              attrKwList = []
              fpToAttributeKeywords.set(rel.file_fingerprint, attrKwList)
            }

            let structuredList = fpToStructuredTags.get(rel.file_fingerprint)
            if (!structuredList) {
              structuredList = []
              fpToStructuredTags.set(rel.file_fingerprint, structuredList)
            }

            // 模型 B：name_path 物化列已删除，按 code_path 拆段实时译名（禁物化）
            // 优先使用 AOT 受控概念名、file_tags_private 展示名与 tag_aliases 规范名，严禁把 8 位哈希段塞入聚类关键词
            const codeSegs = (rel.code_path || '').split('/').filter(Boolean)
            const isAttributeTag = isAttributeDimensionPath(codeSegs, rel.tag_code)
            const targetKwList = isAttributeTag ? attrKwList : kwList
            const resolvedSegs = codeSegs.map(resolveSegmentName).filter(Boolean)
            const namePath = resolvedSegs.length ? '/' + resolvedSegs.join('/') : ''

            const name =
              (rel.private_tag_name &&
              !isRawTagCode(rel.private_tag_name) &&
              !isHashLikeCodeSegment(rel.private_tag_name)
                ? rel.private_tag_name.trim()
                : '') || resolveSegmentName(rel.tag_code)

            if (
              name &&
              !isHashLikeCodeSegment(name) &&
              isCandidateWordAdmissible(name).admissible &&
              !targetKwList.includes(name)
            ) {
              targetKwList.push(name)
              structuredList.push({
                code: rel.tag_code,
                name,
                namePath: namePath || undefined,
                tagGroup: group as TagProvenanceGroup
              })
            }
            // V3 §4.3：精准提取主色调与地理位置维度标签（仅首个高置信度叶名）
            if (
              name &&
              !isHashLikeCodeSegment(name) &&
              isCandidateWordAdmissible(name).admissible
            ) {
              const rootCode = codeSegs[0] || ''
              if (
                !fpToColor.has(rel.file_fingerprint) &&
                (rootCode === DIMENSION_CODES.MAIN_COLOR ||
                  rel.tag_code === DIMENSION_CODES.MAIN_COLOR)
              ) {
                fpToColor.set(rel.file_fingerprint, name)
              }
              if (
                !fpToLocation.has(rel.file_fingerprint) &&
                (rootCode === DIMENSION_CODES.GEOGRAPHICAL_LOCATION ||
                  rel.tag_code === DIMENSION_CODES.GEOGRAPHICAL_LOCATION)
              ) {
                fpToLocation.set(rel.file_fingerprint, name)
              }
            }
            if (codeSegs.length > 0) {
              const rawLeafCode = codeSegs[codeSegs.length - 1]
              const leafSeg = rawLeafCode ? resolveSegmentName(rawLeafCode) : ''
              if (
                leafSeg &&
                !isHashLikeCodeSegment(leafSeg) &&
                isCandidateWordAdmissible(leafSeg).admissible &&
                !targetKwList.includes(leafSeg)
              ) {
                targetKwList.push(leafSeg)
              }

              // V3 §4.1：提取非属性标签的受控本体上位词链（按 DIMENSION_CODES 剔除根维度段，不含叶自身，近→远顺序）
              if (!isAttributeTag && codeSegs.length >= 2) {
                const ancestorCodes = codeSegs
                  .slice(0, -1)
                  .filter(seg => !ALL_DIMENSION_ROOT_CODES.has(seg))
                const hypernymChain: string[] = []
                for (let idx = ancestorCodes.length - 1; idx >= 0; idx--) {
                  const hName = resolveSegmentName(ancestorCodes[idx])
                  if (
                    hName &&
                    hName !== leafSeg &&
                    !isHashLikeCodeSegment(hName) &&
                    isCandidateWordAdmissible(hName).admissible &&
                    !hypernymChain.includes(hName)
                  ) {
                    hypernymChain.push(hName)
                  }
                }
                if (hypernymChain.length > 0) {
                  let chains = fpToHypernymPaths.get(rel.file_fingerprint)
                  if (!chains) {
                    chains = []
                    fpToHypernymPaths.set(rel.file_fingerprint, chains)
                  }
                  const chainKey = hypernymChain.join('>')
                  if (!chains.some(c => c.join('>') === chainKey)) {
                    chains.push(hypernymChain)
                  }
                }
              }
            }
          }
        } catch (err: any) {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[FileSemanticRepresentationService] 读取标签关系分批失败: ${err?.message ?? err}`
          )
        }
      }
    }

    // 3. 构建初步证据对象映射表
    const evidenceMap = new Map<number, SemanticEvidence>()
    for (const row of rawFileRows) {
      const fp = row.file_fingerprint || ''
      const smartName = (row.smart_name || '').trim()
      const rawName = (row.name || '').trim()
      const displayName = smartName || rawName || path.basename(row.path)
      const fileCategory = getFileCategory(rawName || row.path)
      let keywords = fp ? fpToKeywords.get(fp) || [] : []
      if (keywords.length === 0) {
        const stem = path.parse(rawName).name
        const baseName = stem
          .replace(/[\[【][^\]】]*[\]】]/g, ' ')
          .replace(/[\-_]?\d{4}[-_.]\d{1,2}[-_.]\d{1,2}\s*$/, '')
          .trim()
        const tokens = baseName.split(/[\s_\-\.\(\)\[\]【】_—·，,]+/).filter(Boolean)
        const kwList: string[] = []
        for (const tok of tokens) {
          if (
            tok.length >= 2 &&
            tok.length <= 15 &&
            !/^\d+$/.test(tok) &&
            !isHashLikeCodeSegment(tok) &&
            isCandidateWordAdmissible(tok).admissible &&
            !kwList.includes(tok)
          ) {
            kwList.push(tok)
          }
        }
        if (kwList.length === 0) {
          const fallbackToken = baseName.trim() || stem.trim() || rawName.trim()
          if (
            fallbackToken.length >= 2 &&
            fallbackToken.length <= 15 &&
            !isHashLikeCodeSegment(fallbackToken) &&
            isCandidateWordAdmissible(fallbackToken).admissible
          ) {
            kwList.push(fallbackToken)
          }
        }
        keywords = kwList
      }

      const rawCanonicalText = row.canonical_text || null
      let canonicalText = (row.canonical_text || '').trim()
      if (!canonicalText) {
        // JIT 纯文本兜底计算（使用标准统一公式）
        canonicalText = buildSemanticText({
          displayName,
          rawName,
          description: row.description || undefined,
          tags: fp ? fpToStructuredTags.get(fp) || [] : [],
          contents: {
            content: extractContentText(row.content),
            ocr: extractContentText(row.ocr),
            asr: extractContentText(row.asr),
            lrc: extractContentText(row.lrc)
          },
          createdYear: parseCreatedYear(row.created_at),
          author: row.author ? String(row.author).trim() || undefined : undefined,
          language: row.language ? String(row.language).trim() || undefined : undefined,
          qualityLevel: inferQualityLevel(row.quality_score)
        })
      }

      const attributeKeywords = fp ? fpToAttributeKeywords.get(fp) || [] : []
      const hypernymPaths = fp ? fpToHypernymPaths.get(fp) || [] : []
      const language = row.language ? String(row.language).trim() || null : null
      const color = fp ? fpToColor.get(fp) || null : null
      const location = fp ? fpToLocation.get(fp) || null : null

      evidenceMap.set(row.file_id, {
        fileId: row.file_id,
        fileFingerprint: fp,
        displayName,
        canonicalText,
        rawCanonicalText,
        keywords,
        attributeKeywords,
        hypernymPaths: hypernymPaths.length > 0 ? hypernymPaths : undefined,
        language,
        color,
        location,
        fileCategory: fileCategory || undefined
      })
    }

    // 4. 若无需向量，直接按输入顺序返回证据
    if (!options?.requireVector) {
      return fileIds
        .map(id => evidenceMap.get(id))
        .filter((ev): ev is SemanticEvidence => Boolean(ev))
    }

    // 5. 必须获取向量：直读 zvec {fp} 主槽并执行自愈补偿
    const vectorByFp = new Map<string, number[]>()
    const queryFps = Array.from(new Set(fps.filter(fp => fp && !fp.includes(':'))))
    const encoderWhitelist = new Set<number>(resolveQueryEncoderFilter(activeProfile))

    for (let i = 0; i < queryFps.length; i += vectorChunkSize) {
      const chunk = queryFps.slice(i, i + vectorChunkSize)
      try {
        const resp = await this.getOmniClient().getVectors(chunk, activeDim, timeoutMs)
        if (resp && Array.isArray(resp.vectors)) {
          for (const item of resp.vectors) {
            if (!encoderWhitelist.has(item.encoderId)) continue
            if (!item.vector || item.vector.length !== activeDim) continue
            vectorByFp.set(item.fileFingerprint, item.vector)
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[FileSemanticRepresentationService] 直读 Omni zvec 向量分批异常: ${err?.message ?? err}`
        )
      }
    }

    // 6. 关联向量并对缺失项触发自愈修复或批量 JIT
    const missingJitItems: Array<{ evidence: SemanticEvidence; fp: string; text: string }> = []

    for (const row of rawFileRows) {
      const evidence = evidenceMap.get(row.file_id)
      if (!evidence) continue

      const fp = row.file_fingerprint
      if (fp && vectorByFp.has(fp)) {
        evidence.vector = vectorByFp.get(fp)
        continue
      }

      if (!fp) continue

      if (options?.readOnly || row.is_analyzed === 0) {
        // 纯读模式（如整理归类）或在途未分析文件：收集待编码文本，稍后统一执行单次批量 JIT
        const textToEmbed =
          evidence.canonicalText ||
          buildFilePrompt({
            rawName: row.name,
            smartName: row.smart_name || undefined,
            description: row.description || undefined
          } as any) ||
          evidence.displayName
        missingJitItems.push({ evidence, fp, text: textToEmbed })
      } else {
        // 已分析完成文件且允许写回：委托 canonicalTextService.solidify(fp) 固化主槽
        if (row.canonical_vector_state === 'failed') {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[FileSemanticRepresentationService] canonical 向量已处于 failed 状态，接入软熔断跳过阻塞重试: fp=${fp}`
          )
        } else {
          try {
            const outcome = await this.getCanonicalTextService().solidify(fp)
            if (outcome === 'ready' || outcome === 'unchanged') {
              const resp = await this.getOmniClient().getVectors([fp], activeDim, 2000)
              const matched = resp?.vectors?.find(
                v => encoderWhitelist.has(v.encoderId) && v.vector?.length === activeDim
              )
              if (matched) {
                evidence.vector = matched.vector
                vectorByFp.set(fp, matched.vector)
              }
            }
          } catch (solidifyErr: any) {
            logger.warn(
              LogCategory.FILE_ORGANIZATION,
              `[FileSemanticRepresentationService] 委托固化自愈失败: fp=${fp}, 原因=${solidifyErr?.message ?? solidifyErr}`
            )
          }
        }
      }
    }

    // 7. 单次批量执行所有收集到的内存 JIT 编码（统一 BATCH_SIZE=64 + 动态超时，按文件数上报进度）
    if (missingJitItems.length > 0) {
      const BATCH_SIZE = 64
      const totalFiles = missingJitItems.length
      for (let i = 0; i < totalFiles; i += BATCH_SIZE) {
        const slice = missingJitItems.slice(i, i + BATCH_SIZE)
        const processedFiles = Math.min(i + slice.length, totalFiles)
        const dynamicTimeoutMs = Math.min(30000, Math.max(8000, slice.length * 300))
        if (options?.onProgress) {
          try {
            options.onProgress(
              processedFiles,
              totalFiles,
              t('正在分析文件内容 ({processed}/{total})...', {
                processed: processedFiles,
                total: totalFiles
              })
            )
          } catch {
            // 安全忽略进度回调异常
          }
        }
        try {
          const res = await this.getOmniService().batchEmbedText(
            slice.map(item => item.text),
            {
              profile: activeProfile,
              dim: activeDim,
              timeoutMs: dynamicTimeoutMs
            }
          )
          if (res?.vectors) {
            for (let idx = 0; idx < slice.length; idx++) {
              const vec = res.vectors[idx]
              if (vec && (vec.length === activeDim || isTestEnvironment())) {
                slice[idx].evidence.vector = vec
                if (slice[idx].fp) {
                  vectorByFp.set(slice[idx].fp, vec)
                }
              }
            }
          }
        } catch (embedErr: any) {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[FileSemanticRepresentationService] 批量内存 JIT 编码失败 (batchSize=${slice.length}, timeoutMs=${dynamicTimeoutMs}): 原因=${embedErr?.message ?? embedErr}`
          )
        }
      }
    }

    return fileIds
      .map(id => evidenceMap.get(id))
      .filter((ev): ev is SemanticEvidence => Boolean(ev))
  }

  /**
   * 轻量批量加载文件元数据与指纹（严禁 JOIN file_contents 大 BLOB，统一 json_each 单参数绑定）
   *
   * 供批量整理向量匹配编排器阶段 1 使用：
   * - 一次性拉取全量 fileIds 的 fileFingerprint 与 FileMetaItem（含 extension/file_group/tags/ancestorTagNames）；
   * - 批量调用 resolveTagDisplayNames 一次译出所有叶子标签与去根噪（排除 TOP_LEVEL_ROOT_CODES）的祖先概念展示名；
   * - 保留 sqlite_master / PRAGMA 探测以兼容无 tag_paths 等轻量单测库。
   */
  batchLoadFileMetaAndFingerprints(
    fileIds: number[],
    locale?: string
  ): {
    metaByFileId: Record<number, FileMetaItem>
    fpByFileId: Map<number, string>
  } {
    const metaByFileId: Record<number, FileMetaItem> = {}
    const fpByFileId = new Map<number, string>()
    if (!fileIds || fileIds.length === 0) {
      return { metaByFileId, fpByFileId }
    }

    const db = this.getDb()
    const config = this.getConfig()
    const targetLocale = normalizeSupportedLocale(
      locale || config.getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
    )
    const uniqueIds = Array.from(new Set(fileIds))

    const filesCols = new Set(
      (db.prepare('PRAGMA table_info(files)').all() as Array<{ name: string }>).map(c => c.name)
    )
    const hasTagRelations = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_tag_relations'")
        .get()
    )
    const hasTagPaths = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tag_paths'").get()
    )

    const extCol = filesCols.has('extension') ? 'f.extension' : 'NULL AS extension'
    const groupCol = filesCols.has('file_group') ? 'f.file_group' : 'NULL AS file_group'
    const smartCol = filesCols.has('smart_name') ? 'f.smart_name' : 'NULL AS smart_name'
    const descCol = filesCols.has('description') ? 'f.description' : 'NULL AS description'

    const fpToFileIds = new Map<string, number[]>()

    const CHUNK_SIZE = 1000
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE)
      try {
        const rows = db
          .prepare(
            `
            SELECT
              wf.id AS file_id,
              wf.name AS raw_name,
              wf.file_fingerprint AS file_fingerprint,
              ${extCol},
              ${groupCol},
              ${smartCol},
              ${descCol}
            FROM workspace_files wf
            LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
            WHERE wf.id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
          `
          )
          .all(JSON.stringify(chunk)) as Array<{
          file_id: number
          raw_name: string | null
          file_fingerprint: string | null
          extension: string | null
          file_group: string | null
          smart_name: string | null
          description: string | null
        }>

        for (const row of rows) {
          metaByFileId[row.file_id] = {
            smartName: row.smart_name || undefined,
            rawName: row.raw_name || `file_${row.file_id}`,
            tags: [],
            ancestorTagNames: [],
            tagCodes: [],
            codePaths: [],
            description: row.description || undefined,
            fileGroup: row.file_group || undefined,
            extension: row.extension || undefined
          }
          if (row.file_fingerprint) {
            fpByFileId.set(row.file_id, row.file_fingerprint)
            let list = fpToFileIds.get(row.file_fingerprint)
            if (!list) {
              list = []
              fpToFileIds.set(row.file_fingerprint, list)
            }
            list.push(row.file_id)
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[FileSemanticRepresentationService] 轻量加载文件基础元数据失败: ${err?.message ?? err}`
        )
      }
    }

    if (!hasTagRelations || fpToFileIds.size === 0) {
      return { metaByFileId, fpByFileId }
    }

    const allFps = Array.from(fpToFileIds.keys())
    const allCodesToResolve = new Set<string>()
    const pendingTagRows: Array<{
      file_fingerprint: string
      tag_code: string | null
      code_path: string | null
    }> = []

    const ftrCols = new Set(
      (db.prepare('PRAGMA table_info(file_tag_relations)').all() as Array<{ name: string }>).map(
        c => c.name
      )
    )
    const hasPathIdCol = ftrCols.has('path_id')
    const hasDirectCodePathCol = ftrCols.has('code_path')

    for (let i = 0; i < allFps.length; i += CHUNK_SIZE) {
      const fpChunk = allFps.slice(i, i + CHUNK_SIZE)
      try {
        const sql =
          hasTagPaths && hasPathIdCol
            ? `
              SELECT
                ftr.file_fingerprint,
                ftr.tag_code,
                tp.code_path
              FROM file_tag_relations ftr
              LEFT JOIN tag_paths tp ON tp.path_id = ftr.path_id
              WHERE ftr.file_fingerprint IN (SELECT value FROM json_each(?))
              ORDER BY ftr.file_fingerprint ASC, COALESCE(ftr.confidence, 0) DESC, ftr.tag_code ASC
            `
            : `
              SELECT
                ftr.file_fingerprint,
                ftr.tag_code,
                ${hasDirectCodePathCol ? 'ftr.code_path' : 'NULL AS code_path'}
              FROM file_tag_relations ftr
              WHERE ftr.file_fingerprint IN (SELECT value FROM json_each(?))
              ORDER BY ftr.file_fingerprint ASC, COALESCE(ftr.confidence, 0) DESC, ftr.tag_code ASC
            `
        const rows = db.prepare(sql).all(JSON.stringify(fpChunk)) as Array<{
          file_fingerprint: string
          tag_code: string | null
          code_path: string | null
        }>
        for (const row of rows) {
          pendingTagRows.push(row)
          if (row.tag_code) allCodesToResolve.add(row.tag_code)
          if (row.code_path) {
            const chain = row.code_path.split('/').filter(Boolean)
            for (const seg of chain) {
              if (!TOP_LEVEL_ROOT_CODES.has(seg)) {
                allCodesToResolve.add(seg)
              }
            }
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[FileSemanticRepresentationService] 轻量加载标签关系失败: ${err?.message ?? err}`
        )
      }
    }

    // 单次批量解析所有去重受控码（消除 N+1 SQLite 查询）
    const displayMap: Record<string, string> = {}
    if (allCodesToResolve.size > 0) {
      const codeList = Array.from(allCodesToResolve)
      try {
        if (typeof databaseService.resolveTagDisplayNames === 'function') {
          const resolved = databaseService.resolveTagDisplayNames(codeList, targetLocale, db)
          Object.assign(displayMap, resolved)
        } else {
          for (const c of codeList) {
            displayMap[c] = getCanonicalConceptName(c) || c.split('.').pop() || c
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[FileSemanticRepresentationService] 批量解析标签展示名失败: ${err?.message ?? err}`
        )
      }
    }

    const resolveReadable = (code: string): string => {
      const mapped = displayMap[code] || getCanonicalConceptName(code) || ''
      if (mapped && mapped !== code && !isRawTagCode(mapped) && !isHashLikeCodeSegment(mapped)) {
        return mapped.trim()
      }
      const fallback = readableCodeSegment(code)
      return fallback && !isRawTagCode(fallback) && !isHashLikeCodeSegment(fallback)
        ? fallback.trim()
        : ''
    }

    for (const row of pendingTagRows) {
      const targetFileIds = fpToFileIds.get(row.file_fingerprint)
      if (!targetFileIds) continue
      const chain = row.code_path ? row.code_path.split('/').filter(Boolean) : []
      const leafCode = chain.length > 0 ? chain[chain.length - 1] : row.tag_code || ''
      const leafName = leafCode ? resolveReadable(leafCode) : ''
      const ancestorNames: string[] = []
      if (chain.length > 1) {
        for (let idx = 0; idx < chain.length - 1; idx++) {
          const ancCode = chain[idx]
          if (TOP_LEVEL_ROOT_CODES.has(ancCode)) continue
          const ancName = resolveReadable(ancCode)
          if (ancName && !ancestorNames.includes(ancName)) {
            ancestorNames.push(ancName)
          }
        }
      }

      for (const fId of targetFileIds) {
        const meta = metaByFileId[fId]
        if (!meta) continue
        if (row.tag_code && !meta.tagCodes?.includes(row.tag_code)) {
          meta.tagCodes?.push(row.tag_code)
        }
        if (chain.length > 0) {
          meta.codePaths?.push(chain)
        }
        if (leafName && !meta.tags?.includes(leafName)) {
          meta.tags?.push(leafName)
        }
        for (const ancName of ancestorNames) {
          if (!meta.ancestorTagNames?.includes(ancName)) {
            meta.ancestorTagNames?.push(ancName)
          }
        }
      }
    }

    return { metaByFileId, fpByFileId }
  }

  /**
   * 仅获取指定指纹的纯净 Canonical 聚焦向量
   * 严格仅查 {fp} 主槽，绝不触碰 {fp}:tc0 或 {fp}:c0 切片槽。
   */
  async resolveCanonicalVectors(
    fingerprints: string[],
    dim?: number
  ): Promise<Map<string, number[]>> {
    const result = new Map<string, number[]>()
    if (!fingerprints || fingerprints.length === 0) {
      return result
    }

    const config = this.getConfig()
    const profile = config.getValue<string>('AI_EMBEDDING_PROFILE') || 'classic_light'
    const isGemma = (profile || '').toLowerCase().includes('gemma')
    const activeProfile = isGemma ? 'gemma_unified' : 'classic_light'
    const configuredDim = config.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512
    const targetDim = dim || (isGemma ? configuredDim : 384)

    // 严禁查询包含冒号的切片指纹
    const cleanFps = Array.from(
      new Set(
        fingerprints.map(fp => (fp || '').trim()).filter(fp => fp.length > 0 && !fp.includes(':'))
      )
    )

    if (cleanFps.length === 0) {
      return result
    }

    const encoderWhitelist = new Set<number>(resolveQueryEncoderFilter(activeProfile))
    const CHUNK_SIZE = 200

    for (let i = 0; i < cleanFps.length; i += CHUNK_SIZE) {
      const chunk = cleanFps.slice(i, i + CHUNK_SIZE)
      try {
        const resp = await this.getOmniClient().getVectors(chunk, targetDim, 5000)
        if (resp && Array.isArray(resp.vectors)) {
          for (const item of resp.vectors) {
            if (!encoderWhitelist.has(item.encoderId)) continue
            if (!item.vector || item.vector.length !== targetDim) continue
            result.set(item.fileFingerprint, item.vector)
          }
        }
      } catch (err: any) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[FileSemanticRepresentationService] resolveCanonicalVectors 异常: ${err?.message ?? err}`
        )
      }
    }

    return result
  }
}

/** 进程级公共单例服务 */
export const fileSemanticRepresentationService = new FileSemanticRepresentationService()
