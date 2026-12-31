import type { Database } from 'better-sqlite3'
import {
  getCanonicalConceptName,
  logger,
  LogCategory,
  type SemanticTagInput
} from '@firefly/shared'
import { decompressText } from '../../../utils/text-compressor'
import { extractFileGroupCategoryName } from '../../analysis-queue-service/file-processor/omni-category'
import { isHallucinatedFileDescription } from '../../analysis-queue-service/file-processor/resolve-file-description'
import {
  denoiseShortcutName,
  isUserPathSegmentAuthor,
  type FileProvenanceMeta
} from '../../ai/canonical-file-card'

/**
 * 存量 `.lnk`/`.url` 四步幂等修复版本号。
 * 故意独立于 `SEMANTIC_TEXT_VERSION`（严禁全局自增 `SEMANTIC_TEXT_VERSION` 触发全库重嵌入）。
 * - v1: 清洗 `<user>` 路径段 `author`、去噪 `smart_name`、清理受污染 `ai`/`rule` 标签
 * - v2: 清洗幻觉/占位 `files.description` 并回填真实 PE/快捷方式 provenance 描述
 */
export const CURRENT_LNK_REPAIR_VERSION = 2

export interface LnkRepairTarget {
  fileFingerprint: string
  filePath: string
  rawName: string
}

export interface LnkRepairDeps {
  /** 步骤 1：重跑 provenance 提取（复用 T03 Win32 四道安全校验链） */
  extractProvenance(filePath: string): Promise<FileProvenanceMeta | null>
  /** 步骤 4：重建 `canonical_text` 并触发定向重嵌入（完成后才写入 `lnk_repair_version`） */
  rebuildAndReembed(fileFingerprint: string): Promise<void>
}

export interface LnkRepairResult {
  fileFingerprint: string
  repaired: boolean
  authorCleaned: boolean
  deletedAiTags: number
  deletedRuleTags: number
  smartNameDenoised: boolean
}

/**
 * 判断字符串是否为编码哈希段或无意义机器码（如 `_ext.<slug>.9d969efc` 的末段、
 * `builtin.h_9d969efc` / `builtin.t_28db7fe6` 或 8 位以上数字+十六进制字母混合哈希）。
 * 含至少 1 位数字与 1 位 a-f 字母的 8+ 位纯 hex 串在 10 语自然词汇中零误杀。
 */
export function isHashLikeCodeSegment(value: string): boolean {
  const trimmed = (value || '').trim()
  if (!trimmed) return false
  if (/^(?:[ht]_)?[0-9a-f]{8}$/i.test(trimmed) && /\d/.test(trimmed)) return true
  if (/^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i.test(trimmed)) return true
  return false
}

/**
 * 判断字符串是否仍为未译名的原始受控/扩展代码（避免误把代码原文当成可读标签名）。
 */
export function isRawTagCode(value: string): boolean {
  const trimmed = (value || '').trim()
  return (
    trimmed.startsWith('builtin.') ||
    trimmed.startsWith('omw.') ||
    trimmed.startsWith('hownet.') ||
    trimmed.startsWith('_ext.') ||
    trimmed.startsWith('dim.')
  )
}

/**
 * 受控 code 的可读段回退：
 * - OMW/HowNet 末段是词性标记（n/v/a/r/s），若前一段为纯数字 synset ID（如 `omw.10332385.n`），
 *   则无可读词形，返回空串而不是泄露数字 ID；
 * - `_ext.<slug>.<8hex>` / `builtin.h_<8hex>` / `builtin.t_<8hex>` 末段是哈希摘要，
 *   严禁将 8 位十六进制哈希当作可读段返回（会导致智能聚类生成无意义的 hash 目录名），返回空串。
 */
export function readableCodeSegment(code: string): string {
  const parts = code.split('.')
  const last = parts[parts.length - 1] || code
  if (parts.length >= 2 && /^[nvasr]$/.test(last)) {
    const prev = parts[parts.length - 2] || ''
    return /^\d+$/.test(prev) || isHashLikeCodeSegment(prev) ? '' : prev
  }
  if (/^(?:[ht]_)?[0-9a-f]{8}$/i.test(last)) {
    return ''
  }
  if (/^\d+$/.test(last)) {
    return ''
  }
  return last
}

/** canonical 固化状态机状态取值（vector-semantic-text-unified-scheme §3.3 状态表）
 * - pending     文本已固化、向量未完成（崩溃可恢复，立即重试）
 * - ready       canonical 向量已写入（幂等跳过）
 * - visual_only 仅 gemma 无字图片：保留阶段一视觉向量，不写 canonical 向量
 * - skipped     文本过短/仅机器名，无有效语义（不重试）
 * - failed      嵌入或 upsert 失败（下次分析/回填重试）
 */
export type CanonicalVectorState = 'pending' | 'ready' | 'visual_only' | 'skipped' | 'failed'

/** files 表 canonical 三列读出的单行记录 */
export interface CanonicalRecord {
  canonicalText: string | null
  canonicalTextHash: string | null
  canonicalVectorState: CanonicalVectorState | null
}

/** 参与语义文本组装的源数据（按文件内容指纹取最终分析产物） */
export interface CanonicalSourceData {
  /** files 行是否存在（指纹未登记时无需固化） */
  exists: boolean
  /** 最终智能命名（files.smart_name） */
  smartName: string | null
  /** 本次分析路径的文件名（workspace_files.name，取最近一条已分析物理引用） */
  rawName: string | null
  /** AI 描述（files.description） */
  description: string | null
  /** 文件分组（files.file_group，已兼容 JSON 容器形态） */
  fileGroup: string | null
  /** 标签集合（结构化，tagGroup 原样透传，由 shared 构建器 fail-closed 过滤） */
  tags: SemanticTagInput[]
  /** 正文候选（content/ocr/asr/lrc 已解压为明文） */
  contents: { content: string; ocr: string; asr: string; lrc: string }
  /** 文件创建年份（从 files.created_at 提取） */
  createdYear?: number | null
  /** AI提取的作者信息（files.author） */
  author?: string | null
  /** 文件自身语言（files.language） */
  language?: string | null
  /** 画质等级（从 file_contents.quality_score 推断） */
  qualityLevel?: 'low' | 'medium' | 'high' | 'excellent' | null
}

/** 按 canonical_vector_state 批量查询的入参（供回填 / 切换失效使用） */
export interface CanonicalStateQuery {
  /** 目标状态集合；null 表示同时匹配 canonical_vector_state IS NULL */
  states: ReadonlyArray<CanonicalVectorState | null>
  /** 批量大小（方案 §3.10 回填按批 32） */
  batchSize: number
  /** 续跑游标：只返回 file_fingerprint 大于该值的行（按指纹字典序断点续跑） */
  afterFingerprint?: string | null
  /** 是否只统计已分析文件（workspace_files.is_analyzed = 1） */
  analyzedOnly?: boolean
}

/**
 * canonical 语义文本三列 DAO（工单 04）。
 *
 * 职责边界：只做 SQL 读写与压缩 BLOB 解压，不感知档位/哈希/嵌入；
 * 状态机流转与 single-flight 由 canonical-text-service 负责。
 */
export class CanonicalDao {
  constructor(private db: Database) {}

  /** 读取 canonical 三列；files 行不存在时返回 null */
  getCanonicalRecord(fileFingerprint: string): CanonicalRecord | null {
    if (!fileFingerprint) return null
    const row = this.db
      .prepare(
        `SELECT canonical_text, canonical_text_hash, canonical_vector_state
         FROM files WHERE file_fingerprint = ?`
      )
      .get(fileFingerprint) as
      | {
          canonical_text: string | null
          canonical_text_hash: string | null
          canonical_vector_state: string | null
        }
      | undefined
    if (!row) return null
    return {
      canonicalText: row.canonical_text,
      canonicalTextHash: row.canonical_text_hash,
      canonicalVectorState: (row.canonical_vector_state as CanonicalVectorState | null) ?? null
    }
  }

  /**
   * 写入 canonical 三列（pending / skipped 等整行固化均走此入口）。
   * 使用 COALESCE 语义外的直接赋值：调用方给 null 即如实置 NULL（如 skipped 的 hash）。
   */
  writeCanonicalRecord(
    fileFingerprint: string,
    record: { text: string | null; hash: string | null; state: CanonicalVectorState }
  ): void {
    this.db
      .prepare(
        `UPDATE files
         SET canonical_text = ?, canonical_text_hash = ?, canonical_vector_state = ?
         WHERE file_fingerprint = ?`
      )
      .run(record.text, record.hash, record.state, fileFingerprint)
  }

  /** 只推进状态位（ready / visual_only / failed），不动已固化的文本与哈希 */
  updateCanonicalVectorState(fileFingerprint: string, state: CanonicalVectorState): void {
    this.db
      .prepare(`UPDATE files SET canonical_vector_state = ? WHERE file_fingerprint = ?`)
      .run(state, fileFingerprint)
  }

  /* ---------------- 工单 06：档位切换维护 ---------------- */

  /**
   * 状态失效（方案 §3.10「切换第一步」）：
   * 把 `is_analyzed=1 AND canonical_text IS NOT NULL AND state IN ('ready','visual_only')`
   * 的行按批置 `pending`。
   *
   * 硬约束：
   * - `skipped` 保持跳过（文本本身无有效语义，切档不该复活它）；
   * - `canonical_text` / `canonical_text_hash` 原样保留（文本未变，只是向量维度/空间失效）；
   * - 按批 32、按指纹升序，可重复调用直到返回 0（与视觉探活同批推进）。
   */
  invalidateStaleCanonicalStates(batchSize = 32): number {
    const size = Math.max(1, Math.floor(batchSize))
    const result = this.db
      .prepare(
        `UPDATE files SET canonical_vector_state = 'pending'
         WHERE file_fingerprint IN (
           SELECT files.file_fingerprint FROM files
           WHERE files.canonical_text IS NOT NULL
             AND files.canonical_vector_state IN ('ready','visual_only')
             AND EXISTS (SELECT 1 FROM workspace_files wf
                         WHERE wf.file_fingerprint = files.file_fingerprint AND wf.is_analyzed = 1)
           ORDER BY files.file_fingerprint ASC
           LIMIT ?
         )`
      )
      .run(size)
    return result.changes
  }

  /**
   * 统计各 canonical 状态的已分析文件数（供设置页重建计数，方案 §3.10「禁止静默空召回」）。
   * 返回的 Map 一定包含全部五个状态键，缺省为 0。
   */
  countCanonicalByState(analyzedOnly = true): Record<CanonicalVectorState, number> {
    const counts: Record<CanonicalVectorState, number> = {
      pending: 0,
      ready: 0,
      visual_only: 0,
      skipped: 0,
      failed: 0
    }
    const analyzedClause = analyzedOnly
      ? `AND EXISTS (SELECT 1 FROM workspace_files wf
                     WHERE wf.file_fingerprint = files.file_fingerprint AND wf.is_analyzed = 1)`
      : ''
    const rows = this.db
      .prepare(
        `SELECT files.canonical_vector_state AS state, COUNT(*) AS n
         FROM files
         WHERE files.canonical_vector_state IS NOT NULL ${analyzedClause}
         GROUP BY files.canonical_vector_state`
      )
      .all() as Array<{ state: string; n: number }>
    for (const row of rows) {
      const state = row.state as CanonicalVectorState
      if (state in counts) counts[state] = row.n
    }
    return counts
  }

  /** 统计 `canonical_vector_state IS NULL`（从未计算）的已分析文件数 */
  countCanonicalNullState(analyzedOnly = true): number {
    const analyzedClause = analyzedOnly
      ? `AND EXISTS (SELECT 1 FROM workspace_files wf
                     WHERE wf.file_fingerprint = files.file_fingerprint AND wf.is_analyzed = 1)`
      : ''
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM files
         WHERE files.canonical_vector_state IS NULL ${analyzedClause}`
      )
      .get() as { n: number }
    return row.n
  }

  /**
   * 按 file_group 批量查询已分析文件的指纹（游标分页）。
   * 供物理向量探活使用：视觉槽探活只需图片分组（CLIP / gemma 视觉向量只对图片产出）。
   */
  listAnalyzedFingerprintsByFileGroup(query: {
    fileGroups: ReadonlyArray<string>
    batchSize: number
    afterFingerprint?: string | null
  }): string[] {
    if (query.fileGroups.length === 0) return []
    const size = Math.max(1, Math.floor(query.batchSize))
    const normalizedGroups = query.fileGroups
      .map(raw => extractFileGroupCategoryName(raw) ?? (typeof raw === 'string' ? raw.trim() : ''))
      .filter(Boolean)
    if (normalizedGroups.length === 0) return []
    const placeholders = normalizedGroups.map(() => '?').join(',')
    const params: any[] = [...normalizedGroups]
    let cursorClause = ''
    if (query.afterFingerprint) {
      cursorClause = 'AND files.file_fingerprint > ?'
      params.push(query.afterFingerprint)
    }
    params.push(size)
    const rows = this.db
      .prepare(
        `SELECT files.file_fingerprint
         FROM files
         WHERE (CASE
           WHEN LTRIM(files.file_group) LIKE '{%' AND json_valid(files.file_group) = 1 AND json_type(files.file_group, '$.group') = 'text'
             THEN json_extract(files.file_group, '$.group')
           WHEN LTRIM(files.file_group) NOT LIKE '{%' THEN files.file_group
           ELSE NULL
         END) IN (${placeholders}) ${cursorClause}
           AND EXISTS (SELECT 1 FROM workspace_files wf
                       WHERE wf.file_fingerprint = files.file_fingerprint AND wf.is_analyzed = 1)
         ORDER BY files.file_fingerprint ASC
         LIMIT ?`
      )
      .all(...params) as Array<{ file_fingerprint: string }>
    return rows.map(r => r.file_fingerprint)
  }

  /**
   * 批量把指定指纹的 canonical 状态置 `pending`（不触碰 canonical_text）。
   * 供「向量被删除但 state 仍为 ready」的探空回填写入重嵌队列使用。
   */
  markCanonicalPending(fileFingerprints: ReadonlyArray<string>): number {
    if (fileFingerprints.length === 0) return 0
    const placeholders = fileFingerprints.map(() => '?').join(',')
    const result = this.db
      .prepare(
        `UPDATE files SET canonical_vector_state = 'pending'
         WHERE file_fingerprint IN (${placeholders})
           AND files.canonical_text IS NOT NULL`
      )
      .run(...fileFingerprints)
    return result.changes
  }

  /**
   * 批量查询已分析文件指纹（游标分页，与视觉槽探活共用同一推进方式）。
   * 供「当前档位全部活跃槽位」探活使用：文本槽（classic 384 / gemma activeDim）的候选全集。
   */
  listAnalyzedFingerprints(query: {
    batchSize: number
    afterFingerprint?: string | null
  }): string[] {
    const size = Math.max(1, Math.floor(query.batchSize))
    const params: any[] = []
    let cursorClause = ''
    if (query.afterFingerprint) {
      cursorClause = 'AND files.file_fingerprint > ?'
      params.push(query.afterFingerprint)
    }
    params.push(size)
    const rows = this.db
      .prepare(
        `SELECT files.file_fingerprint
         FROM files
         WHERE EXISTS (SELECT 1 FROM workspace_files wf
                       WHERE wf.file_fingerprint = files.file_fingerprint AND wf.is_analyzed = 1)
         ${cursorClause}
         ORDER BY files.file_fingerprint ASC
         LIMIT ?`
      )
      .all(...params) as Array<{ file_fingerprint: string }>
    return rows.map(r => r.file_fingerprint)
  }

  /**
   * 把指纹解析为可入队重析的物理引用（path/name/size/type）。
   * 一个指纹可能对应多条物理路径，取最近分析过的一条作为代表。
   */
  listReanalysisInputs(
    fileFingerprints: ReadonlyArray<string>
  ): Array<{ fileFingerprint: string; path: string; name: string; size: number; type: string }> {
    if (fileFingerprints.length === 0) return []
    const out: Array<{
      fileFingerprint: string
      path: string
      name: string
      size: number
      type: string
    }> = []
    for (const fp of fileFingerprints) {
      const row = this.db
        .prepare(
          `SELECT wf.path AS path, wf.name AS name,
                  COALESCE(f.size, 0) AS size, COALESCE(f.extension, '') AS type
           FROM workspace_files wf
           JOIN files f ON wf.file_fingerprint = f.file_fingerprint
           WHERE wf.file_fingerprint = ?
           ORDER BY wf.is_analyzed DESC, wf.last_analyzed_at DESC, wf.id DESC
           LIMIT 1`
        )
        .get(fp) as { path: string; name: string; size: number; type: string } | undefined
      if (!row) continue
      out.push({
        fileFingerprint: fp,
        path: row.path,
        name: row.name,
        size: row.size ?? 0,
        type: row.type ?? ''
      })
    }
    return out
  }

  /**
   * 按 canonical_vector_state 批量查询指纹（游标分页，可断点续跑）。
   * states 含 null 时同时匹配 IS NULL（未计算的旧数据/新扫描行）。
   */
  listCanonicalFingerprintsByState(query: CanonicalStateQuery): string[] {
    const conditions: string[] = []
    const params: any[] = []

    const stateCondition = this.buildStateCondition(query.states)
    if (stateCondition.sql) {
      conditions.push(stateCondition.sql)
      params.push(...stateCondition.params)
    }

    if (query.analyzedOnly) {
      conditions.push(
        `EXISTS (SELECT 1 FROM workspace_files wf
                 WHERE wf.file_fingerprint = files.file_fingerprint AND wf.is_analyzed = 1)`
      )
    }

    if (query.afterFingerprint) {
      conditions.push(`files.file_fingerprint > ?`)
      params.push(query.afterFingerprint)
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(query.batchSize)

    const rows = this.db
      .prepare(
        `SELECT files.file_fingerprint
         FROM files
         ${whereClause}
         ORDER BY files.file_fingerprint ASC
         LIMIT ?`
      )
      .all(...params) as Array<{ file_fingerprint: string }>
    return rows.map(r => r.file_fingerprint)
  }

  /** 组装 state IN (...) / IS NULL 条件（null 入参表示匹配未计算行） */
  private buildStateCondition(states: ReadonlyArray<CanonicalVectorState | null>): {
    sql: string
    params: string[]
  } {
    const nonNull = states.filter((s): s is CanonicalVectorState => s !== null)
    const includeNull = states.some(s => s === null)
    const parts: string[] = []
    if (nonNull.length > 0) {
      parts.push(`files.canonical_vector_state IN (${nonNull.map(() => '?').join(',')})`)
    }
    if (includeNull) {
      parts.push(`files.canonical_vector_state IS NULL`)
    }
    if (parts.length === 0) return { sql: '', params: [] }
    return { sql: `(${parts.join(' OR ')})`, params: [...nonNull] }
  }

  /**
   * 加载 canonical 固化所需的源数据：
   * files.smart_name / description / file_group + 最近一条物理引用的文件名 + 标签 + 解压后的正文候选。
   */
  loadCanonicalSourceData(fileFingerprint: string): CanonicalSourceData {
    const empty: CanonicalSourceData = {
      exists: false,
      smartName: null,
      rawName: null,
      description: null,
      fileGroup: null,
      tags: [],
      contents: { content: '', ocr: '', asr: '', lrc: '' },
      createdYear: null,
      author: null,
      language: null,
      qualityLevel: null
    }
    if (!fileFingerprint) return empty

    // 探测 workspace_files 是否有 path 列（兼容轻量单测的最小 schema）
    const wfCols = new Set(
      (this.db.prepare('PRAGMA table_info(workspace_files)').all() as Array<{ name: string }>).map(
        c => c.name
      )
    )
    const rawPathColExpr = wfCols.has('path')
      ? `(SELECT wf.path FROM workspace_files wf
          WHERE wf.file_fingerprint = f.file_fingerprint
          ORDER BY wf.is_analyzed DESC, wf.last_analyzed_at DESC, wf.id DESC
          LIMIT 1) AS raw_path`
      : 'NULL AS raw_path'

    const row = this.db
      .prepare(
        `SELECT f.smart_name, f.description, f.file_group, f.author, f.language, f.created_at,
                (SELECT wf.name FROM workspace_files wf
                 WHERE wf.file_fingerprint = f.file_fingerprint
                 ORDER BY wf.is_analyzed DESC, wf.last_analyzed_at DESC, wf.id DESC
                 LIMIT 1) AS raw_name,
                ${rawPathColExpr}
         FROM files f
         WHERE f.file_fingerprint = ?`
      )
      .get(fileFingerprint) as
      | {
          smart_name: string | null
          description: string | null
          file_group: string | null
          raw_name: string | null
          raw_path: string | null
          author: string | null
          language: string | null
          created_at: string | number | null
        }
      | undefined
    if (!row) return empty

    // 探测 file_contents 是否有 quality_score 列（兼容轻量单测的最小 schema）
    const contentsCols = new Set(
      (this.db.prepare('PRAGMA table_info(file_contents)').all() as Array<{ name: string }>).map(
        c => c.name
      )
    )
    const qualityColExpr = contentsCols.has('quality_score')
      ? 'quality_score'
      : 'NULL AS quality_score'

    const contentsRow = this.db
      .prepare(
        `SELECT content, ocr, asr, lrc, ${qualityColExpr} FROM file_contents WHERE file_fingerprint = ?`
      )
      .get(fileFingerprint) as
      | {
          content: Buffer | string | null
          ocr: Buffer | string | null
          asr: Buffer | string | null
          lrc: Buffer | string | null
          quality_score: number | null
        }
      | undefined

    let tags: SemanticTagInput[] = []
    try {
      const tagRows = this.db
        .prepare(
          `SELECT ftr.tag_code AS code, ft.name AS name, tp.code_path AS code_path, ftr.tag_group AS tag_group
           FROM file_tag_relations ftr
           JOIN tag_paths tp ON tp.path_id = ftr.path_id
           LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
           WHERE ftr.file_fingerprint = ?
           ORDER BY COALESCE(ftr.confidence, 0) DESC, ftr.tag_code ASC, ftr.via_parent_code ASC`
        )
        .all(fileFingerprint) as Array<{
        code: string
        name: string | null
        code_path: string | null
        tag_group: string | null
      }>
      const codeToName = new Map<string, string>()
      for (const t of tagRows) {
        if (t.name && !isRawTagCode(t.name) && !isHashLikeCodeSegment(t.name)) {
          codeToName.set(t.code, t.name)
        }
      }
      tags = tagRows.map(t => {
        // 模型 B：name_path 物化列已删除，按 code_path 拆段实时译名（禁物化）
        // 优先命中 AOT 受控概念名与 file_tags_private 展示名，无法译名的哈希段/数字 ID 直接剔除
        const segs = (t.code_path || '').split('/').filter(Boolean)
        const resolvedSegs = segs
          .map(s => getCanonicalConceptName(s) || codeToName.get(s) || readableCodeSegment(s))
          .filter(Boolean)
        const namePath = resolvedSegs.length ? '/' + resolvedSegs.join('/') : ''
        return {
          name: t.name ?? undefined,
          code: t.code,
          namePath: namePath || undefined,
          // 缺省分组一律原样回传为空串，由 shared 构建器 fail-closed 剔除
          tagGroup: (t.tag_group ?? '') as SemanticTagInput['tagGroup']
        }
      })
    } catch {
      tags = []
    }

    const isShortcut = /\.(?:lnk|url)$/i.test(row.raw_name || row.raw_path || '')
    const cleanedAuthorRaw = row.author ? String(row.author).trim() || null : null
    const cleanedAuthor =
      isShortcut && isUserPathSegmentAuthor(cleanedAuthorRaw, row.raw_path)
        ? null
        : cleanedAuthorRaw

    return {
      exists: true,
      smartName:
        row.smart_name && isShortcut ? denoiseShortcutName(row.smart_name) : row.smart_name,
      rawName: row.raw_name && isShortcut ? denoiseShortcutName(row.raw_name) : row.raw_name,
      description: row.description,
      fileGroup: parseFileGroup(row.file_group),
      tags,
      contents: {
        content: decompressText(contentsRow?.content ?? null),
        ocr: decompressText(contentsRow?.ocr ?? null),
        asr: decompressText(contentsRow?.asr ?? null),
        lrc: decompressText(contentsRow?.lrc ?? null)
      },
      createdYear: parseCreatedYear(row.created_at),
      author: cleanedAuthor,
      language: row.language ? String(row.language).trim() || null : null,
      qualityLevel: inferQualityLevel(contentsRow?.quality_score)
    }
  }

  /**
   * 定向扫描需要执行 W4.2 四步幂等修复的 `.lnk`/`.url` 存量记录：
   * 仅匹配扩展名为 `.lnk` 或 `.url` 且 `files.meta.lnk_repair_version < CURRENT_LNK_REPAIR_VERSION` 的行。
   * 严禁波及非快捷方式文件。
   */
  listShortcutTargetsNeedingRepair(limit: number = 200): LnkRepairTarget[] {
    const rows = this.db
      .prepare(
        `SELECT f.file_fingerprint AS file_fingerprint,
                wf.path AS file_path,
                wf.name AS raw_name
         FROM files f
         JOIN workspace_files wf ON wf.file_fingerprint = f.file_fingerprint
         WHERE (LOWER(wf.name) LIKE '%.lnk' OR LOWER(wf.name) LIKE '%.url')
           AND CASE WHEN json_valid(f.meta) = 1 THEN COALESCE(CAST(json_extract(f.meta, '$.lnk_repair_version') AS INTEGER), 0) ELSE 0 END < ?
         GROUP BY f.file_fingerprint
         ORDER BY f.file_fingerprint ASC
         LIMIT ?`
      )
      .all(CURRENT_LNK_REPAIR_VERSION, limit) as Array<{
      file_fingerprint: string
      file_path: string
      raw_name: string
    }>

    return rows.map(r => ({
      fileFingerprint: r.file_fingerprint,
      filePath: r.file_path,
      rawName: r.raw_name
    }))
  }

  /**
   * 执行单条存量 `.lnk`/`.url` 四步幂等修复管道：
   * - 步骤 1：重跑 provenance 提取（拿到 `targetKind` / PE `ProductName` / `FileDescription`）；
   * - 步骤 2：JSON 字段级 Merge `files.meta`（不提前写 `lnk_repair_version`），
   *           清洗匹配 `<user>` 路径段的自动提取 `author`（保留手填/合法 PE `author`）与脏名称尾缀；
   * - 步骤 3：经由 `file_fingerprint` 清理受污染的自动标签关联 `file_tag_relations.source IN ('ai', 'rule')`，
   *           严格保留 `'user'`；
   * - 步骤 4：重建 `canonical_text` 并触发定向重嵌，**仅在步骤 4 成功后同事务写入 `files.meta.lnk_repair_version`**
   *           （确保步骤 2→4 间崩溃可幂等续跑）。
   */
  async repairSingleShortcut(
    target: LnkRepairTarget,
    deps: LnkRepairDeps
  ): Promise<LnkRepairResult> {
    const row = this.db
      .prepare(`SELECT meta, author, smart_name FROM files WHERE file_fingerprint = ?`)
      .get(target.fileFingerprint) as
      | { meta: string | null; author: string | null; smart_name: string | null }
      | undefined

    if (!row) {
      return {
        fileFingerprint: target.fileFingerprint,
        repaired: false,
        authorCleaned: false,
        deletedAiTags: 0,
        deletedRuleTags: 0,
        smartNameDenoised: false
      }
    }

    // 步骤 1：重跑 provenance 提取
    const prov = await deps.extractProvenance(target.filePath)

    // 步骤 2 & 步骤 3 在同一事务内执行：事务内重读最新行做字段级 merge（严禁提前写入 lnk_repair_version）
    let deletedAiTags = 0
    let deletedRuleTags = 0
    let authorCleaned = false
    let smartNameDenoised = false
    let rowExists = true
    const txStep2And3 = this.db.transaction(() => {
      const latestRow = this.db
        .prepare(
          `SELECT meta, author, smart_name, description FROM files WHERE file_fingerprint = ?`
        )
        .get(target.fileFingerprint) as
        | {
            meta: string | null
            author: string | null
            smart_name: string | null
            description: string | null
          }
        | undefined
      if (!latestRow) {
        rowExists = false
        return
      }

      let metaObj: Record<string, unknown> = {}
      let metaCorrupt = false
      if (latestRow.meta) {
        try {
          const parsed = JSON.parse(latestRow.meta)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            metaObj = parsed as Record<string, unknown>
          } else {
            metaCorrupt = true
            logger.warn(
              LogCategory.DATABASE,
              `[CanonicalDao] repairSingleShortcut encountered non-object meta JSON for ${target.fileFingerprint}; preserving raw meta`
            )
          }
        } catch (err) {
          metaCorrupt = true
          logger.warn(
            LogCategory.DATABASE,
            `[CanonicalDao] repairSingleShortcut encountered invalid meta JSON for ${target.fileFingerprint}; preserving raw meta: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }

      if (!metaCorrupt && prov) {
        const existingProv =
          metaObj.provenance &&
          typeof metaObj.provenance === 'object' &&
          !Array.isArray(metaObj.provenance)
            ? (metaObj.provenance as Record<string, unknown>)
            : {}
        metaObj.provenance = {
          ...existingProv,
          ...(prov.downloadHost !== undefined ? { downloadHost: prov.downloadHost } : {}),
          ...(prov.targetProgram !== undefined ? { targetProgram: prov.targetProgram } : {}),
          ...(prov.targetKind !== undefined ? { targetKind: prov.targetKind } : {}),
          ...(prov.shortcutDescription !== undefined
            ? { shortcutDescription: prov.shortcutDescription }
            : {}),
          ...(prov.fileDescription !== undefined ? { fileDescription: prov.fileDescription } : {}),
          ...(prov.productName !== undefined ? { productName: prov.productName } : {})
        }
      }

      authorCleaned = isUserPathSegmentAuthor(latestRow.author, target.filePath)
      const nextAuthor = authorCleaned ? null : latestRow.author

      const nextSmartName = latestRow.smart_name
        ? denoiseShortcutName(latestRow.smart_name)
        : latestRow.smart_name
      smartNameDenoised = Boolean(latestRow.smart_name && nextSmartName !== latestRow.smart_name)

      // 清洗空正文快捷方式的幻觉/占位描述，并优先用真实 PE / 快捷方式 provenance 描述回填
      // （支持复用已有 metaObj.provenance，无需重跑外部进程即可完成历史库升级回填）
      const effectiveProv =
        !metaCorrupt &&
        metaObj.provenance &&
        typeof metaObj.provenance === 'object' &&
        !Array.isArray(metaObj.provenance)
          ? (metaObj.provenance as FileProvenanceMeta)
          : prov
      const provDesc =
        prov?.fileDescription?.trim() ||
        prov?.shortcutDescription?.trim() ||
        prov?.productName?.trim() ||
        effectiveProv?.fileDescription?.trim() ||
        effectiveProv?.shortcutDescription?.trim() ||
        effectiveProv?.productName?.trim() ||
        null
      const currentDesc = latestRow.description?.trim() || ''
      const nextDescription =
        !currentDesc || isHallucinatedFileDescription(currentDesc)
          ? provDesc
          : latestRow.description

      const nextMetaStr = metaCorrupt ? latestRow.meta : JSON.stringify(metaObj)
      this.db
        .prepare(
          `UPDATE files SET meta = ?, author = ?, smart_name = ?, description = ? WHERE file_fingerprint = ?`
        )
        .run(nextMetaStr, nextAuthor, nextSmartName, nextDescription, target.fileFingerprint)

      // 严格按实测库真相：经 file_fingerprint 关联删除 source IN ('ai', 'rule')，保留 'user'
      const delAi = this.db
        .prepare(`DELETE FROM file_tag_relations WHERE file_fingerprint = ? AND source = 'ai'`)
        .run(target.fileFingerprint)
      const delRule = this.db
        .prepare(`DELETE FROM file_tag_relations WHERE file_fingerprint = ? AND source = 'rule'`)
        .run(target.fileFingerprint)
      deletedAiTags = delAi.changes
      deletedRuleTags = delRule.changes
    })
    txStep2And3()

    if (!rowExists) {
      return {
        fileFingerprint: target.fileFingerprint,
        repaired: false,
        authorCleaned: false,
        deletedAiTags: 0,
        deletedRuleTags: 0,
        smartNameDenoised: false
      }
    }

    // 步骤 4：重建 canonical_text 并触发定向重嵌；仅成功后才同事务写入 lnk_repair_version
    await deps.rebuildAndReembed(target.fileFingerprint)

    const txMarkDone = this.db.transaction(() => {
      const latest = this.db
        .prepare(`SELECT meta FROM files WHERE file_fingerprint = ?`)
        .get(target.fileFingerprint) as { meta: string | null } | undefined
      let latestMeta: Record<string, unknown> = {}
      let latestMetaCorrupt = false
      if (latest?.meta) {
        try {
          const parsed = JSON.parse(latest.meta)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            latestMeta = parsed as Record<string, unknown>
          } else {
            latestMetaCorrupt = true
            logger.warn(
              LogCategory.DATABASE,
              `[CanonicalDao] txMarkDone encountered non-object meta JSON for ${target.fileFingerprint}; preserving raw meta and skipping lnk_repair_version write`
            )
          }
        } catch (err) {
          latestMetaCorrupt = true
          logger.warn(
            LogCategory.DATABASE,
            `[CanonicalDao] txMarkDone encountered invalid meta JSON for ${target.fileFingerprint}; preserving raw meta and skipping lnk_repair_version write: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
      if (!latestMetaCorrupt) {
        latestMeta.lnk_repair_version = CURRENT_LNK_REPAIR_VERSION
        this.db
          .prepare(`UPDATE files SET meta = ? WHERE file_fingerprint = ?`)
          .run(JSON.stringify(latestMeta), target.fileFingerprint)
      }
    })
    txMarkDone()

    return {
      fileFingerprint: target.fileFingerprint,
      repaired: true,
      authorCleaned,
      deletedAiTags,
      deletedRuleTags,
      smartNameDenoised
    }
  }
}

/**
 * files.file_group 兼容两种形态：纯字符串枚举值（'image'）与 JSON 容器
 * （`{"group":"image","mime_type":...}`，与 getFileAnalysisResult 的解析口径一致）。
 */
function parseFileGroup(fileGroup: string | null): string | null {
  if (!fileGroup) return null
  if (fileGroup.startsWith('{') || fileGroup.startsWith('[')) {
    try {
      const parsed = JSON.parse(fileGroup)
      return typeof parsed?.group === 'string' ? parsed.group : null
    } catch {
      return null
    }
  }
  return fileGroup
}

/** 解析文件创建年份（仅支持 1970-2099 年合法范围） */
export function parseCreatedYear(createdAt: any): number | null {
  if (!createdAt) return null
  if (typeof createdAt === 'number') {
    const d = new Date(createdAt > 1e11 ? createdAt : createdAt * 1000)
    const y = d.getFullYear()
    return y >= 1970 && y <= 2099 ? y : null
  }
  const s = String(createdAt).trim()
  const match = s.match(/^(\d{4})/)
  if (match) {
    const y = parseInt(match[1], 10)
    return y >= 1970 && y <= 2099 ? y : null
  }
  return null
}

/** 从质量分数推断画质等级（low / medium / high / excellent） */
export function inferQualityLevel(
  score: number | null | undefined
): 'low' | 'medium' | 'high' | 'excellent' | null {
  if (typeof score !== 'number' || isNaN(score)) return null
  if (score >= 9.0) return 'excellent'
  if (score >= 7.5) return 'high'
  if (score >= 5.0) return 'medium'
  return 'low'
}
