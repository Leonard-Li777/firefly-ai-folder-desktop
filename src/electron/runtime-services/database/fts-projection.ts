import { buildPinyinIndexRow } from '../utils/pinyin-text'
import { LogCategory, logger } from '@firefly/shared'
// Stage2 S-B：展示名与 locale 经纯 Node SSOT 模块解析（零 electron-conf 依赖链）
import { resolveTagDisplayNamesSSOT } from './database-service/tag-display-ssot'
import * as path from 'node:path'

export const PINYIN_DIRTY_BATCH_SIZE = 450
export const PINYIN_DIRTY_FULL_SCAN_THRESHOLD = 5_000

/**
 * 全表将非 0 的 `files.pinyin_state` 置为 0（用于单批变更受控码 > 5,000 时替代大 IN 反查）。
 * 可直接在外部 SQLite 事务内复用。
 */
export function markAllFilesPinyinDirty(db: any): number {
  if (!db) return 0
  try {
    const hasFiles = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'`)
      .get()
    if (!hasFiles) return 0
    const res = db.prepare(`UPDATE files SET pinyin_state = 0 WHERE pinyin_state != 0`).run()
    return Number(res?.changes ?? 0)
  } catch (error) {
    logger.warn(LogCategory.DATABASE_SERVICE, '[FtsProjection] 全表标脏 pinyin_state 失败:', error)
    return 0
  }
}

/**
 * 在外部 SQLite 事务内可复用的拼音标脏辅助函数：
 * 按 `file_tag_relations UNION file_chunk_tags` 以 ≤ 500 码分片反查受影响文件，
 * 持久化置位 `UPDATE files SET pinyin_state = 0 WHERE pinyin_state != 0`。
 */
export function markFilesPinyinDirtyForTagCodes(db: any, codes: readonly string[]): number {
  if (!db || !Array.isArray(codes) || codes.length === 0) return 0
  const uniqueCodes = Array.from(new Set(codes.filter(c => typeof c === 'string' && c.length > 0)))
  if (uniqueCodes.length === 0) return 0

  try {
    const tables = new Set(
      (
        db
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = 'table' AND name IN ('files', 'file_tag_relations', 'file_chunk_tags')`
          )
          .all() as Array<{ name: string }>
      ).map(r => r.name)
    )
    if (!tables.has('files')) return 0
    const hasRelations = tables.has('file_tag_relations')
    const hasChunkTags = tables.has('file_chunk_tags')
    if (!hasRelations && !hasChunkTags) return 0

    let totalChanges = 0
    for (let i = 0; i < uniqueCodes.length; i += PINYIN_DIRTY_BATCH_SIZE) {
      const batch = uniqueCodes.slice(i, i + PINYIN_DIRTY_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      let res: { changes?: number }
      if (hasRelations && hasChunkTags) {
        res = db
          .prepare(
            `UPDATE files
             SET pinyin_state = 0
             WHERE pinyin_state != 0
               AND file_fingerprint IN (
                 SELECT file_fingerprint FROM file_tag_relations WHERE tag_code IN (${placeholders})
                 UNION
                 SELECT file_fingerprint FROM file_chunk_tags WHERE tag_code IN (${placeholders})
               )`
          )
          .run(...batch, ...batch)
      } else if (hasRelations) {
        res = db
          .prepare(
            `UPDATE files
             SET pinyin_state = 0
             WHERE pinyin_state != 0
               AND file_fingerprint IN (
                 SELECT file_fingerprint FROM file_tag_relations WHERE tag_code IN (${placeholders})
               )`
          )
          .run(...batch)
      } else {
        res = db
          .prepare(
            `UPDATE files
             SET pinyin_state = 0
             WHERE pinyin_state != 0
               AND file_fingerprint IN (
                 SELECT file_fingerprint FROM file_chunk_tags WHERE tag_code IN (${placeholders})
               )`
          )
          .run(...batch)
      }
      totalChanges += Number(res?.changes ?? 0)
    }
    return totalChanges
  } catch (error) {
    logger.warn(
      LogCategory.DATABASE_SERVICE,
      '[FtsProjection] 按 tag_code 标脏 pinyin_state 失败:',
      {
        error,
        codeCount: uniqueCodes.length
      }
    )
    return 0
  }
}

export const FTS_BODY_COL_PRIORITY = ['content', 'multimodal_content', 'ocr', 'lrc', 'asr'] as const
export const FTS_BODY_COL_MAX_CHARS = 65_536
export const FTS_BODY_TOTAL_MAX_CHARS = 98_304

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * UTF-16 代理对安全切片（左退对齐，防撕裂 Emoji / CJK Ext B 代理对）：
 * - 若 start 落在低代理位（前一位为高代理），向内右移 1 码元避免越界重叠前段；
 * - 若 end 落在低代理位（前一位为高代理），向左回退 1 码元确保绝不产出孤立高代理且长度严格 <= end - start。
 */
function sliceAligned(text: string, rawStart: number, rawEnd: number): string {
  let start = Math.max(0, Math.min(text.length, Math.floor(rawStart)))
  let end = Math.max(start, Math.min(text.length, Math.floor(rawEnd)))
  if (start > 0 && start < text.length) {
    if (isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
      start += 1
    }
  }
  if (end > start && end < text.length) {
    if (isLowSurrogate(text.charCodeAt(end)) && isHighSurrogate(text.charCodeAt(end - 1))) {
      end -= 1
    }
  }
  if (end <= start) return ''
  return text.slice(start, end)
}

/**
 * 正文 FTS 确定性采样封顶函数（Spec §2.2 / §3.1）：
 * - quota <= 0 返回 ''；text.length <= quota 原样返回；
 * - quota < 8 或 L < floor(quota * 1.3) 直接执行代理对安全头部连续截断（消除三段重叠）；
 * - 其余执行头 60% + 中段连续区间 20% + 尾 20% 非重叠切片，以 '\n' 分隔并硬 clamp 保证严格 <= quota。
 */
export function sampleTextForFtsBody(text: string, maxChars: number): string {
  const quota = Math.floor(maxChars)
  if (!text || quota <= 0) return ''
  const len = text.length
  if (len <= quota) return text
  if (quota < 8 || len < Math.floor(quota * 1.3)) {
    return sliceAligned(text, 0, quota)
  }

  const headLen = Math.floor(quota * 0.6)
  const midLen = Math.floor(quota * 0.2)
  const tailLen = Math.max(0, quota - headLen - midLen - 2)
  const tailStart = len - tailLen
  const midStart = Math.max(headLen, Math.min(Math.floor((len - midLen) / 2), tailStart - midLen))

  const head = sliceAligned(text, 0, headLen)
  const mid = sliceAligned(text, midStart, Math.min(tailStart, midStart + midLen))
  const tail = sliceAligned(text, tailStart, len)
  const joined = `${head}\n${mid}\n${tail}`
  return sliceAligned(joined, 0, quota)
}

/**
 * 五列固定优先级贪心总预算采样（单列 64K / 单文件总预算 96K 字符，Spec §3.1）。
 */
export function sampleBodyColumnsForFts(body: {
  content?: string
  multimodalContent?: string
  ocr?: string
  lrc?: string
  asr?: string
}): {
  content: string
  multimodal_content: string
  ocr: string
  lrc: string
  asr: string
} {
  const rawByCol: Record<(typeof FTS_BODY_COL_PRIORITY)[number], string> = {
    content: body.content ?? '',
    multimodal_content: body.multimodalContent ?? '',
    ocr: body.ocr ?? '',
    lrc: body.lrc ?? '',
    asr: body.asr ?? ''
  }
  const result: Record<(typeof FTS_BODY_COL_PRIORITY)[number], string> = {
    content: '',
    multimodal_content: '',
    ocr: '',
    lrc: '',
    asr: ''
  }
  let remaining = FTS_BODY_TOTAL_MAX_CHARS
  for (const col of FTS_BODY_COL_PRIORITY) {
    if (remaining <= 0) {
      result[col] = ''
      continue
    }
    const quota = Math.min(FTS_BODY_COL_MAX_CHARS, remaining)
    const sampled = sampleTextForFtsBody(rawByCol[col], quota)
    result[col] = sampled
    remaining = Math.max(0, remaining - sampled.length)
  }
  return result
}

interface FtsCachedStmts {
  deleteMetaStmt?: any
  insertMetaStmt?: any
  dirtyPinyinStmt?: any
  deleteBodyStmt?: any
  insertBodyStmt?: any
  deletePinyinStmt?: any
  upsertPinyinStmt?: any
  selectFileIdByFpStmt?: any
  selectMetaRowByFpStmt?: any
  selectTagRelationsByFpStmt?: any
}

/**
 * 按 Database 连接实例弱引用缓存高频预编译 Statement（Ticket 04）：
 * 连接切换或关闭后自动失效回收，避免批处理循环中反复编译相同 SQL。
 */
const ftsStmtCacheByDb = new WeakMap<object, FtsCachedStmts>()

/**
 * FTS Projection Service (Ticket 10 · 全文检索与拼音正排联合投影).
 *
 * 统一承载：
 * 1. 拼音索引正排投影（write-through/reconciler 唯一归属）。
 * 2. 冷热双 FTS5 投影：热元数据 syncMetaFts / 冷正文 syncBodyFts 同事务直写，拼音 write-through。
 */
export class FtsProjectionService {
  constructor(private db: any) {}

  private getStmt(key: keyof FtsCachedStmts, sql: string): any {
    if (!this.db || ('open' in this.db && this.db.open === false)) {
      if (this.db && typeof this.db === 'object') {
        ftsStmtCacheByDb.delete(this.db)
      }
      throw new Error('[FtsProjectionService] 数据库连接已关闭或不可用')
    }
    let cache = ftsStmtCacheByDb.get(this.db)
    if (!cache) {
      cache = {}
      ftsStmtCacheByDb.set(this.db, cache)
    }
    if (!cache[key]) {
      cache[key] = this.db.prepare(sql)
    }
    return cache[key]
  }

  /**
   * 构建并写入拼音索引行（原 file-pinyin-fts-sync.ts 逻辑）。
   * 返回 true 表示写入了中文拼音行，false 表示无中文并已清理旧行；
   * 支持透传 prebuiltRow 避免调用方判空与写入重复计算。
   */
  projectPinyin(
    fingerprint: string,
    rid: number,
    fields: { name: string; smartName: string; description: string; tagsText: string },
    prebuiltRow?: ReturnType<typeof buildPinyinIndexRow>
  ): boolean {
    const row =
      prebuiltRow !== undefined
        ? prebuiltRow
        : buildPinyinIndexRow({
            name: fields.name,
            smartName: fields.smartName,
            description: fields.description,
            tags: fields.tagsText
          })

    if (!row) {
      this.getStmt('deletePinyinStmt', `DELETE FROM files_pinyin_fts WHERE rowid = ?`).run(rid)
      return false
    }

    this.getStmt(
      'upsertPinyinStmt',
      `INSERT OR REPLACE INTO files_pinyin_fts(rowid, file_fingerprint, name_py, smart_name_py, description_py, tags_py, src_hash)
       VALUES (?,?,?,?,?,?,?)`
    ).run(rid, fingerprint, row.namePy, row.smartNamePy, row.descriptionPy, row.tagsPy, row.srcHash)
    return true
  }

  /**
   * 聚合某文件指纹的标签展示名文本（files_pinyin_fts.tags_py 列，热元数据 FTS 不再存 tags 裸码列）。
   * 一次性将全量 tagCodes 批量委托给读侧 SSOT 解析器 resolveTagDisplayNamesSSOT。
   */
  collectTagsText(fingerprint: string): string {
    try {
      const relationRows = this.getStmt(
        'selectTagRelationsByFpStmt',
        `SELECT tag_code AS id FROM file_tag_relations WHERE file_fingerprint = ?`
      ).all(fingerprint) as Array<{ id: string }>
      if (relationRows.length === 0) return ''
      const tagCodes = relationRows.map(r => r.id).filter(Boolean)
      const displayMap = resolveTagDisplayNamesSSOT(this.db, tagCodes)
      return tagCodes
        .map(code => displayMap[code] || '')
        .filter(Boolean)
        .join(' ')
    } catch (error) {
      logger.warn(LogCategory.DATABASE_SERVICE, '聚合文件标签展示名失败', { error, fingerprint })
      return ''
    }
  }

  /**
   * 批量版 collectTagsText（reconciler 一次窗口一次 SQL）。
   * 返回 null 表示批量失败：调用方必须回退逐行 collectTagsText，绝不把失败当空串处理。
   */
  collectTagsTextBatch(fingerprints: string[]): Map<string, string> | null {
    if (fingerprints.length === 0) return new Map()
    const CHUNK = 400
    const fpToCodes = new Map<string, string[]>()
    const allCodes: string[] = []
    try {
      for (let i = 0; i < fingerprints.length; i += CHUNK) {
        const chunk = fingerprints.slice(i, i + CHUNK)
        const placeholders = chunk.map(() => '?').join(',')
        const rows = this.db
          .prepare(
            `SELECT file_fingerprint AS fp, tag_code AS id
             FROM file_tag_relations
             WHERE file_fingerprint IN (${placeholders})`
          )
          .all(...chunk) as Array<{ fp: string; id: string }>
        for (const r of rows) {
          if (!r.id) continue
          allCodes.push(r.id)
          const arr = fpToCodes.get(r.fp)
          if (arr) arr.push(r.id)
          else fpToCodes.set(r.fp, [r.id])
        }
      }
      const displayMap = resolveTagDisplayNamesSSOT(this.db, allCodes)
      const out = new Map<string, string>()
      for (const [fp, codes] of fpToCodes) {
        out.set(
          fp,
          codes
            .map(code => displayMap[code] || '')
            .filter(Boolean)
            .join(' ')
        )
      }
      return out
    } catch (error) {
      logger.warn(LogCategory.DATABASE_SERVICE, '批量聚合文件标签展示名失败，回退逐行查询', {
        error,
        count: fingerprints.length
      })
      return null
    }
  }

  /**
   * 同事务可复用拼音标脏入口：按受控码集合置位受影响文件 `files.pinyin_state = 0`。
   */
  markFilesPinyinDirtyForTagCodes(codes: readonly string[]): number {
    return markFilesPinyinDirtyForTagCodes(this.db, codes)
  }

  static markFilesPinyinDirtyForTagCodes(db: any, codes: readonly string[]): number {
    return markFilesPinyinDirtyForTagCodes(db, codes)
  }

  /**
   * Issue 03 Step 2：热元数据同事务直写（零 BLOB 解压、零 tags 裸码列）。
   * rowid 显式锚定 files.id（VACUUM 免疫），标签变更时置 pinyin_state=0 供 P1-D 回填。
   */
  syncMetaFts(
    fileId: number,
    meta: {
      fileFingerprint: string
      name: string
      smartName?: string
      description?: string
      author?: string
    }
  ): void {
    if (!fileId) return
    this.getStmt('deleteMetaStmt', `DELETE FROM files_meta_fts WHERE rowid = ?`).run(fileId)
    this.getStmt(
      'insertMetaStmt',
      `INSERT INTO files_meta_fts(rowid, file_fingerprint, name, smart_name, description, author)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      fileId,
      meta.fileFingerprint,
      meta.name ?? '',
      meta.smartName ?? '',
      meta.description ?? '',
      meta.author ?? ''
    )
    // 元数据文本变化 → 拼音投影陈旧；纯 ASCII（state=2）永久免重扫
    this.getStmt(
      'dirtyPinyinStmt',
      `UPDATE files SET pinyin_state = 0 WHERE id = ? AND pinyin_state <> 2`
    ).run(fileId)
  }

  /** Issue 03 Step 2 + Spec §2.2：冷正文同事务直写明文（唯一写入口 SSOT 五列代理对安全采样封顶） */
  syncBodyFts(
    fileId: number,
    body: {
      fileFingerprint: string
      content?: string
      multimodalContent?: string
      ocr?: string
      lrc?: string
      asr?: string
    }
  ): void {
    if (!fileId) return
    const sampled = sampleBodyColumnsForFts(body)
    this.getStmt('deleteBodyStmt', `DELETE FROM files_body_fts WHERE rowid = ?`).run(fileId)
    this.getStmt(
      'insertBodyStmt',
      `INSERT INTO files_body_fts(rowid, file_fingerprint, content, multimodal_content, ocr, lrc, asr)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      fileId,
      body.fileFingerprint,
      sampled.content,
      sampled.multimodal_content,
      sampled.ocr,
      sampled.lrc,
      sampled.asr
    )
  }

  /**
   * 按指纹解析 files.id 后投影冷正文（写入方只有 fingerprint 时的薄适配）。
   * rowid 依旧显式锚定 files.id；查不到文件时告警返回，绝不构造错位 FTS 行。
   */
  syncBodyFtsByFingerprint(
    fingerprint: string,
    body: {
      content?: string
      multimodalContent?: string
      ocr?: string
      lrc?: string
      asr?: string
    }
  ): void {
    if (!fingerprint) return
    const row = this.getStmt(
      'selectFileIdByFpStmt',
      'SELECT id FROM files WHERE file_fingerprint = ?'
    ).get(fingerprint) as { id: number } | undefined
    if (!row) {
      logger.warn(LogCategory.DATABASE_SERVICE, '[FtsProjection] 冷正文投影跳过：文件不存在', {
        fingerprint
      })
      return
    }
    this.syncBodyFts(row.id, { fileFingerprint: fingerprint, ...body })
  }

  /**
   * 单层事务内执行热元数据 + 拼音行重建（不开启嵌套事务 / SAVEPOINT），
   * 供 syncFTSTagsBatch 在外层单事务内循环复用全部预编译语句。
   */
  syncMetaAndPinyinInTx(fingerprint: string, tagsText: string): boolean {
    if (!fingerprint) return false
    const row = this.getStmt(
      'selectMetaRowByFpStmt',
      `SELECT f.id AS rid, f.file_fingerprint,
        COALESCE((SELECT wf.name FROM workspace_files wf WHERE wf.file_fingerprint = f.file_fingerprint LIMIT 1), '') AS name,
        COALESCE(f.smart_name, '') AS smart_name,
        COALESCE(f.description, '') AS description,
        COALESCE(f.author, '') AS author
      FROM files f WHERE f.file_fingerprint = ?`
    ).get(fingerprint) as any
    if (!row) return false

    this.syncMetaFts(row.rid, {
      fileFingerprint: row.file_fingerprint,
      // Spec §Step2：热元数据 name 存去后缀基名（扩展名另有独立列，避免双写放大）
      name: path.basename(row.name, path.extname(row.name)),
      smartName: row.smart_name,
      description: row.description,
      author: row.author
    })
    this.projectPinyin(row.rid ? row.file_fingerprint : fingerprint, row.rid, {
      name: row.name,
      smartName: row.smart_name,
      description: row.description,
      tagsText
    })
    return true
  }

  /**
   * 兼容入口（标签变更 / 手动改标）：仅重建热元数据 + 拼音行。
   * 冷正文由持有明文的写入方调 syncBodyFts，严禁在此解压 BLOB。
   */
  syncFTSTags(fingerprint: string): void {
    if (!fingerprint) return
    try {
      const tagsText = this.collectTagsText(fingerprint)
      this.db.transaction(() => {
        this.syncMetaAndPinyinInTx(fingerprint, tagsText)
      })()
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '同步冷热 FTS 热路失败', { error, fingerprint })
    }
  }
}
