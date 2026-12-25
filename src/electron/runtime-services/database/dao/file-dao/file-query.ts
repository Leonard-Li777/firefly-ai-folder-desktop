import type { Database, Statement } from 'better-sqlite3'
import type { VideoChunkRecord } from '@firefly/types'
import {
  LogCategory,
  logger,
  cleanSmartName,
  isTagProvenanceGroup,
  TAG_PROVENANCE_GROUPS,
  getCanonicalConceptName,
  isTagAdmissible,
  normalizeFileExtension,
  filterSensitiveTagsByPolicy,
  type TagProvenanceGroup
} from '@firefly/shared'
import { getEditionPolicy } from '../../../../../shared/edition'
import { t } from '@app/languages'
import * as path from 'path'
import * as fs from 'fs'
import { AccessTimeBatchUpdater } from '../../access-time-batch-updater'
import { ConfigOrchestrator } from '../../../../config/config-orchestrator'
import {
  isAnalyzedForMode,
  normalizeAnalysisMode,
  type AnalysisMode
} from '../../../../config/analysis-mode'
import {
  compressText,
  decompressText,
  decompressTextAsync,
  compressJson,
  decompressJson
} from '../../../../utils/text-compressor'
import { resolveTagDisplayNamesSSOT } from '../../database-service/tag-display-ssot'

import { FilePinyinFtsSyncMixin } from './file-pinyin-fts-sync'
import {
  dimensionForCode,
  escapeLikePattern,
  FILE_HOT_COLUMNS,
  type FileHotRow,
  mapFtsSearchRow,
  mapHotFileRow,
  SQLITE_IN_CHUNK_SIZE
} from './shared'

/**
 * FileDao 查询/索引 mixin（Ticket 10 · 大文件模块化拆分）。
 *
 * 承载查询过滤与拼音索引 / FTS 标签同步：getAllFiles、searchFilesFTS、
 * searchVirtualDirectoryFTS、getAnalyzedFileByContentHash、getFileByPath、
 * updateFileMetadata、resetFileAnalysis、各 workspace 统计/列表、分析阶段推进、
 * 拼音正排索引 reconciler（syncPinyinIndex* / optimizePinyinIndex）、
 * 以及 FTS tags 同步（syncFTSTags / syncFTSTagsBatch）。
 *
 * 全部代码自 `file-dao.ts` 原样搬移，未改动任何逻辑、命名或注释措辞。
 */
export class FileQueryMixin extends FilePinyinFtsSyncMixin {
  /**
   * 获取文件列表（默认仅走共享 FILE_HOT_COLUMNS 热列投影，零 BLOB 读取）。
   * 仅当显式传入 `{ includeContent: true }` 时按 450 分片回查并异步解压 `fc.content`。
   * 严禁对无参调用做缺省静默截断（防止调用方误判尾页静默丢数据）。
   */
  async getAllFiles(
    limit?: number,
    offset?: number,
    options?: { includeContent?: boolean }
  ): Promise<any[]> {
    let sql = `
      SELECT ${FILE_HOT_COLUMNS}
      FROM workspace_files wf
      LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
      ORDER BY wf.modified_at DESC
    `
    const params: any[] = []
    if (limit !== undefined) {
      sql += ` LIMIT ?`
      params.push(limit)
      if (offset !== undefined) {
        sql += ` OFFSET ?`
        params.push(offset)
      }
    }
    const rows = this.db.prepare(sql).all(...params) as FileHotRow[]

    let contentMap: Map<string, string> | null = null
    if (options?.includeContent && rows.length > 0) {
      contentMap = new Map<string, string>()
      const uniqueFps = Array.from(
        new Set(rows.map(r => r.file_fingerprint).filter((fp): fp is string => Boolean(fp)))
      )
      for (let i = 0; i < uniqueFps.length; i += SQLITE_IN_CHUNK_SIZE) {
        const chunk = uniqueFps.slice(i, i + SQLITE_IN_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(',')
        const contentRows = this.db
          .prepare(
            `SELECT file_fingerprint, content
             FROM file_contents
             WHERE file_fingerprint IN (${placeholders}) AND content IS NOT NULL`
          )
          .all(...chunk) as Array<{ file_fingerprint: string; content: Buffer | string | null }>
        for (const cr of contentRows) {
          const text = await decompressTextAsync(cr.content)
          contentMap.set(cr.file_fingerprint, text)
        }
      }
    }

    return rows.map(row =>
      mapHotFileRow(
        row,
        contentMap && row.file_fingerprint ? contentMap.get(row.file_fingerprint) : undefined
      )
    )
  }

  /**
   * 预查命中指定 LIKE 模式的 tag_code（tag_aliases UNION file_tags_private）。
   * 命中为空时调用方直接省略外层 IN 子查询，避免无意义的关联表扫描。
   */
  private preQueryMatchedTagCodes(likePattern: string): string[] {
    const rows = this.db
      .prepare(
        `
        SELECT tag_code AS code FROM tag_aliases WHERE lemma LIKE ? ESCAPE '|'
        UNION
        SELECT code FROM file_tags_private WHERE name LIKE ? ESCAPE '|'
      `
      )
      .all(likePattern, likePattern) as Array<{ code: string }>
    return rows.map(r => r.code).filter(Boolean)
  }

  /**
   * 将命中的 tag_code 列表安全分片反查为命中的 file_fingerprint 集合（450 分片防 SQLite 变量上限）。
   */
  private resolveFingerprintsByTagCodes(tagCodes: string[]): string[] {
    if (tagCodes.length === 0) return []
    const fpSet = new Set<string>()
    for (let i = 0; i < tagCodes.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = tagCodes.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `
          SELECT DISTINCT ftr.file_fingerprint
          FROM file_tag_relations ftr
          JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
          WHERE tpa.ancestor_code IN (${placeholders})
        `
        )
        .all(...chunk) as Array<{ file_fingerprint: string }>
      for (const r of rows) {
        if (r.file_fingerprint) fpSet.add(r.file_fingerprint)
      }
    }
    return Array.from(fpSet)
  }

  private runShortTermWorkspaceSearch(
    likePattern: string,
    workspaceId: number | undefined,
    limit: number
  ): FileHotRow[] {
    const matchedTagCodes = this.preQueryMatchedTagCodes(likePattern)
    const params: any[] = [likePattern, likePattern, likePattern]
    let tagCondition = ''

    if (matchedTagCodes.length > 0 && matchedTagCodes.length <= SQLITE_IN_CHUNK_SIZE) {
      const placeholders = matchedTagCodes.map(() => '?').join(',')
      tagCondition = `
        OR wf.file_fingerprint IN (
          SELECT ftr.file_fingerprint
          FROM file_tag_relations ftr
          JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
          WHERE tpa.ancestor_code IN (${placeholders})
        )`
      params.push(...matchedTagCodes)
    } else if (matchedTagCodes.length > SQLITE_IN_CHUNK_SIZE) {
      const matchedFps = this.resolveFingerprintsByTagCodes(matchedTagCodes)
      if (matchedFps.length > 0 && matchedFps.length <= SQLITE_IN_CHUNK_SIZE) {
        const placeholders = matchedFps.map(() => '?').join(',')
        tagCondition = ` OR wf.file_fingerprint IN (${placeholders})`
        params.push(...matchedFps)
      } else if (matchedFps.length > SQLITE_IN_CHUNK_SIZE) {
        // 超过单片上限时回落到标准子查询避免变量超限
        tagCondition = `
          OR wf.file_fingerprint IN (
            SELECT ftr.file_fingerprint
            FROM file_tag_relations ftr
            JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
            WHERE tpa.ancestor_code IN (
              SELECT tag_code FROM tag_aliases WHERE lemma LIKE ? ESCAPE '|'
              UNION
              SELECT code FROM file_tags_private WHERE name LIKE ? ESCAPE '|'
            )
          )`
        params.push(likePattern, likePattern)
      }
    }

    let sql = `
      SELECT ${FILE_HOT_COLUMNS}
      FROM workspace_files wf
      LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
      WHERE (wf.name LIKE ? ESCAPE '|' OR f.smart_name LIKE ? ESCAPE '|' OR f.description LIKE ? ESCAPE '|'${tagCondition})
    `
    if (workspaceId) {
      sql += ` AND wf.workspace_id = ?`
      params.push(workspaceId)
    }
    sql += ` ORDER BY wf.modified_at DESC LIMIT ?`
    params.push(limit)

    return this.db.prepare(sql).all(...params) as FileHotRow[]
  }

  private runShortTermVirtualSearch(
    likePattern: string,
    virtualDirectoryId: number | undefined,
    limit: number
  ): Array<FileHotRow & { relative_path: string; virtual_directory_id: number }> {
    const matchedTagCodes = this.preQueryMatchedTagCodes(likePattern)
    const params: any[] = [likePattern, likePattern, likePattern]
    let tagCondition = ''

    if (matchedTagCodes.length > 0 && matchedTagCodes.length <= SQLITE_IN_CHUNK_SIZE) {
      const placeholders = matchedTagCodes.map(() => '?').join(',')
      tagCondition = `
        OR wf.file_fingerprint IN (
          SELECT ftr.file_fingerprint
          FROM file_tag_relations ftr
          JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
          WHERE tpa.ancestor_code IN (${placeholders})
        )`
      params.push(...matchedTagCodes)
    } else if (matchedTagCodes.length > SQLITE_IN_CHUNK_SIZE) {
      const matchedFps = this.resolveFingerprintsByTagCodes(matchedTagCodes)
      if (matchedFps.length > 0 && matchedFps.length <= SQLITE_IN_CHUNK_SIZE) {
        const placeholders = matchedFps.map(() => '?').join(',')
        tagCondition = ` OR wf.file_fingerprint IN (${placeholders})`
        params.push(...matchedFps)
      } else if (matchedFps.length > SQLITE_IN_CHUNK_SIZE) {
        tagCondition = `
          OR wf.file_fingerprint IN (
            SELECT ftr.file_fingerprint
            FROM file_tag_relations ftr
            JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
            WHERE tpa.ancestor_code IN (
              SELECT tag_code FROM tag_aliases WHERE lemma LIKE ? ESCAPE '|'
              UNION
              SELECT code FROM file_tags_private WHERE name LIKE ? ESCAPE '|'
            )
          )`
        params.push(likePattern, likePattern)
      }
    }

    let sql = `
      SELECT ${FILE_HOT_COLUMNS}, vdf.relative_path, vdf.virtual_directory_id
      FROM virtual_directory_files vdf
      JOIN workspace_files wf ON vdf.file_id = wf.id
      LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
      WHERE (wf.name LIKE ? ESCAPE '|' OR f.smart_name LIKE ? ESCAPE '|' OR f.description LIKE ? ESCAPE '|'${tagCondition})
    `
    if (virtualDirectoryId) {
      sql += ` AND vdf.virtual_directory_id = ?`
      params.push(virtualDirectoryId)
    }
    sql += ` ORDER BY wf.modified_at DESC LIMIT ?`
    params.push(limit)

    return this.db.prepare(sql).all(...params) as Array<
      FileHotRow & { relative_path: string; virtual_directory_id: number }
    >
  }

  async searchFilesFTS(query: string, workspaceId?: number): Promise<any[]> {
    if (!query || query.trim().length === 0) return []

    const trimmedQuery = query.trim()

    if (trimmedQuery.length < 3) {
      // Issue 03 Step 3 + Ticket 03：<3 字符短词跳过全部 BLOB 解压，改选热列；
      // 前缀匹配优先（命中可走索引且更贴近用户预期），结果不足 100 条再回落包含匹配并按 wf.id 去重拼接。
      const escaped = escapeLikePattern(trimmedQuery)
      const prefixRows = this.runShortTermWorkspaceSearch(`${escaped}%`, workspaceId, 100)
      const mergedRows: FileHotRow[] = [...prefixRows]

      if (mergedRows.length < 100) {
        const seenIds = new Set<number>(mergedRows.map(r => r.id))
        const containsRows = this.runShortTermWorkspaceSearch(`%${escaped}%`, workspaceId, 100)
        for (const r of containsRows) {
          if (seenIds.has(r.id)) continue
          seenIds.add(r.id)
          mergedRows.push(r)
          if (mergedRows.length >= 100) break
        }
      }

      return mergedRows.map(row => mapFtsSearchRow(row, 0))
    }

    const sanitizedQuery = `"${trimmedQuery.replace(/["]/g, '""')}"`
    const { stmt, extraParams } = this.getFtsSearchStmt(workspaceId)
    const rows = stmt.all(sanitizedQuery, sanitizedQuery, ...extraParams) as any[]
    return rows.map(row => mapFtsSearchRow(row))
  }

  async searchVirtualDirectoryFTS(query: string, virtualDirectoryId?: number): Promise<any[]> {
    if (!query || query.trim().length === 0) return []

    const trimmedQuery = query.trim()

    if (trimmedQuery.length < 3) {
      // Issue 03 Step 3 + Ticket 03：<3 字符短词跳过全部 BLOB 解压，改选热列；
      // 前缀匹配优先，不足 100 条再回落包含匹配并按 wf.id 去重拼接。
      const escaped = escapeLikePattern(trimmedQuery)
      const prefixRows = this.runShortTermVirtualSearch(`${escaped}%`, virtualDirectoryId, 100)
      const mergedRows = [...prefixRows]

      if (mergedRows.length < 100) {
        const seenIds = new Set<number>(mergedRows.map(r => r.id))
        const containsRows = this.runShortTermVirtualSearch(`%${escaped}%`, virtualDirectoryId, 100)
        for (const r of containsRows) {
          if (seenIds.has(r.id)) continue
          seenIds.add(r.id)
          mergedRows.push(r)
          if (mergedRows.length >= 100) break
        }
      }

      return mergedRows.map(row => mapFtsSearchRow(row, 0))
    }

    const sanitizedQuery = `"${trimmedQuery.replace(/["]/g, '""')}"`
    const stmt = this.getFtsVirtualSearchStmt()
    const rows = stmt.all(
      sanitizedQuery,
      sanitizedQuery,
      virtualDirectoryId ?? null,
      virtualDirectoryId ?? null
    ) as any[]
    return rows.map(row => mapFtsSearchRow(row))
  }

  async getAnalyzedFileByContentHash(contentHash: string): Promise<any> {
    try {
      const row = this.db
        .prepare(
          `
        SELECT f.*, fc.*, (SELECT 1 FROM workspace_files wf WHERE wf.file_fingerprint = ? AND wf.is_analyzed = 1 LIMIT 1) as is_analyzed
        FROM files f
        LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
        WHERE f.file_fingerprint = ? 
      `
        )
        .get(contentHash, contentHash) as any

      if (!row || !row.is_analyzed) return null

      const normalizedExt = row.extension
        ? row.extension.startsWith('.')
          ? row.extension
          : `.${row.extension}`
        : ''
      return {
        id: row.file_fingerprint,
        name: row.name,
        smartName: row.smart_name,
        contentHash: row.file_fingerprint,
        size: row.size,
        extension: normalizedExt,
        fileGroup: row.file_group ?? undefined,
        isAnalyzed: true,
        qualityScore: row.quality_score,
        qualityConfidence: row.quality_confidence,
        qualityReasoning: row.quality_reasoning,
        qualityCriteria: row.quality_criteria ? JSON.parse(row.quality_criteria) : undefined,
        description: row.description,
        content: decompressText(row.content),
        multimodalContent: decompressText(row.multimodal_content),
        ocr: decompressText(row.ocr),
        lrc: decompressText(row.lrc),
        asr: decompressText(row.asr),
        groupingReason: row.grouping_reason,
        groupingConfidence: row.grouping_confidence,
        author: row.author,
        language: row.language,
        metadata: decompressJson(row.exif) ?? row.metadata
      }
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '根据内容哈希获取分析文件失败', {
        error,
        contentHash
      })
      return null
    }
  }

  /**
   * 按工作区路径取文件指纹（轻量查询，不联表加载 contents）。
   *
   * 队列项只带 `path` 时需要指纹来寻址 `files` / `file_contents`，此方法提供该跳转。
   */
  getFileFingerprintByPath(filePath: string): string | null {
    if (!filePath) return null
    try {
      const row = this.db
        .prepare(`SELECT file_fingerprint FROM workspace_files WHERE path = ?`)
        .get(filePath) as { file_fingerprint?: string | null } | undefined
      return row?.file_fingerprint ?? null
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '按路径查询文件指纹失败', { error, filePath })
      return null
    }
  }

  /**
   * 按文件 ID 轻量取路径（仅供 query-proxy 服务层复用，避免服务层自行拼 SQL）。
   * 路径所在表与列名属 DAO 领域知识，服务层只调本方法拿 path。
   */
  getFilePathById(id: number): string | null {
    const row = this.db.prepare('SELECT path FROM workspace_files WHERE id = ?').get(id) as
      | { path?: string }
      | undefined
    return row?.path ?? null
  }

  async getFileByPath(filePath: string): Promise<any> {
    try {
      const wf = this.db
        .prepare(
          `
        SELECT * FROM workspace_files 
        WHERE path = ?`
        )
        .get(filePath) as any

      if (!wf) return null

      let fileData: any = {}
      if (wf.file_fingerprint) {
        const fileStmt = this.db.prepare(
          'SELECT * FROM files LEFT JOIN file_contents USING(file_fingerprint) WHERE file_fingerprint = ?'
        )
        const f = fileStmt.get(wf.file_fingerprint) as any
        if (f) fileData = f
      }

      const normalizedExt = fileData.extension
        ? fileData.extension.startsWith('.')
          ? fileData.extension
          : `.${fileData.extension}`
        : wf.path
          ? path.extname(wf.path).toLowerCase()
          : ''

      return {
        id: wf.id,
        name: wf.name,
        path: wf.path,
        contentHash: wf.file_fingerprint,
        parentPath: path.dirname(wf.path),
        size: fileData.size || 0,
        extension: normalizedExt,
        fileGroup: fileData.file_group ?? undefined,
        createdAt: new Date(wf.created_at),
        modifiedAt: new Date(wf.modified_at),
        isSelected: false,
        isAnalyzed: wf.is_analyzed === 1,
        lastAnalyzedAt: wf.last_analyzed_at ? new Date(wf.last_analyzed_at) : undefined,
        qualityScore: fileData.quality_score,
        description: fileData.description,
        content: decompressText(fileData.content),
        multimodalContent: decompressText(fileData.multimodal_content),
        ocr: decompressText(fileData.ocr),
        lrc: decompressText(fileData.lrc),
        asr: decompressText(fileData.asr)
      }
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '根据路径获取文件失败', { error, filePath })
      throw error
    }
  }

  async updateFileMetadata(filePath: string, stats: fs.Stats): Promise<void> {
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE workspace_files SET modified_at = ? WHERE path = ?`)
        .run(stats.mtime.toISOString(), filePath)

      this.db
        .prepare(
          `
        UPDATE files SET modified_at = ?, size = ? 
        WHERE file_fingerprint = (SELECT file_fingerprint FROM workspace_files WHERE path = ?)
      `
        )
        .run(stats.mtime.toISOString(), stats.size, filePath)
    })()
  }

  async updateFileHitStatus(fileFingerprint: string, isHit: boolean): Promise<void> {
    try {
      this.db
        .prepare(
          `
        UPDATE files 
        SET is_hit = ?, last_hit_at = ?, modified_at = ? 
        WHERE file_fingerprint = ?
      `
        )
        .run(
          isHit ? 1 : 0,
          isHit ? new Date().toISOString() : null,
          new Date().toISOString(),
          fileFingerprint
        )
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '更新缓存命中状态失败', { error, fileFingerprint })
    }
  }

  async updateFileThumbnail(filePath: string, thumbnailPath: string | null): Promise<void> {
    this.db
      .prepare('UPDATE workspace_files SET thumbnail_path = ?, modified_at = ? WHERE path = ?')
      .run(thumbnailPath, new Date().toISOString(), filePath)
  }

  async resetFileAnalysis(filePath: string): Promise<string[]> {
    try {
      const fileRecord = this.db
        .prepare(
          `
        SELECT wf.id, wf.file_fingerprint, wf.path, wf.is_analyzed
        FROM workspace_files wf
        WHERE wf.path = ?
      `
        )
        .get(filePath) as
        | { id: number; file_fingerprint: string; path: string; is_analyzed: number }
        | undefined

      if (!fileRecord) {
        logger.warn(LogCategory.DATABASE_SERVICE, '重置文件分析状态失败：数据库中未找到匹配路径', {
          inputPath: filePath
        })
        return []
      }

      const actualId = fileRecord.id
      const actualPath = fileRecord.path
      const fileFingerprint = fileRecord.file_fingerprint

      logger.debug(LogCategory.DATABASE_SERVICE, '找到匹配记录，准备清空数据', {
        actualPath,
        id: actualId,
        isAnalyzed: fileRecord.is_analyzed
      })

      // [RV-03 对齐] 检查该指纹是否仍被其他物理路径/工作区引用：
      // 共享文件（被其他 workspace_files 记录引用）仅重置当前 workspace_files.is_analyzed，不清除全局摘要、切片与向量
      const isSharedFingerprint = fileFingerprint
        ? Boolean(
            this.db
              .prepare(
                `SELECT 1 FROM workspace_files WHERE file_fingerprint = ? AND id != ? LIMIT 1`
              )
              .get(fileFingerprint, actualId)
          )
        : false

      // 收集待清理的 Omni 向量 key（仅独占孤儿指纹才删除主指纹 + 视频时序切片 ${fp}:c${chunkIndex}）
      const vectorsToDelete: string[] = []
      if (fileFingerprint && !isSharedFingerprint) {
        vectorsToDelete.push(fileFingerprint)
        try {
          const chunkRows = this.db
            .prepare(`SELECT chunk_index FROM file_video_chunks WHERE file_fingerprint = ?`)
            .all(fileFingerprint) as Array<{ chunk_index: number }>
          for (const row of chunkRows) {
            vectorsToDelete.push(`${fileFingerprint}:c${row.chunk_index}`)
          }
        } catch {
          // 兼容未创建 file_video_chunks 表的最小单测夹具
        }
      }

      this.db.transaction(() => {
        // 1. 重置 workspace_files 表
        const res1 = this.db
          .prepare(
            `
          UPDATE workspace_files
          SET is_analyzed = 0,
              last_analyzed_at = NULL,
              analysis_error = NULL
          WHERE id = ?
        `
          )
          .run(actualId)

        if (fileFingerprint && !isSharedFingerprint) {
          // 2. 清空 files 表中的分析数据 (创世 Baseline V1：files 表无 category 列，magika 类型识别由标签树承载)
          this.db
            .prepare(
              `
            UPDATE files
            SET smart_name = (SELECT name FROM workspace_files WHERE id = ?),
                smart_name_source = NULL,
                smart_name_template_source = NULL,
                description = NULL,
                author = NULL,
                language = NULL,
                is_hit = 0,
                last_hit_at = NULL
            WHERE file_fingerprint = ?
          `
            )
            .run(actualId, fileFingerprint)

          try {
            this.db
              .prepare(
                `
              UPDATE files
              SET raw_smart_name = NULL,
                  canonical_text = NULL,
                  canonical_text_hash = NULL,
                  canonical_vector_state = NULL
              WHERE file_fingerprint = ?
            `
              )
              .run(fileFingerprint)
          } catch {
            // 兼容未含 canonical 列的最小单测夹具
          }

          // 3. 清空 file_contents 表中的分析数据
          this.db
            .prepare(
              `
            UPDATE file_contents
            SET content = NULL,
                multimodal_content = NULL,
                lrc = NULL,
                asr = NULL,
                exif = NULL,
                analysis_stats = NULL,
                quality_score = NULL,
                quality_confidence = NULL,
                quality_criteria = NULL,
                quality_reasoning = NULL,
                grouping_reason = NULL,
                grouping_confidence = NULL,
                meta = CASE
                  WHEN json_valid(meta) AND json_type(meta) = 'object'
                    THEN json_remove(meta, '$.perception')
                  ELSE '{}'
                END
            WHERE file_fingerprint = ?
          `
            )
            .run(fileFingerprint)

          try {
            this.db
              .prepare(`UPDATE file_contents SET ocr = NULL WHERE file_fingerprint = ?`)
              .run(fileFingerprint)
          } catch {
            // 兼容未含 ocr 列的最小单测夹具
          }

          // P1-5：同步清理 files_body_fts 残留正文索引（仅独占孤儿指纹）
          try {
            const fileRow = this.db
              .prepare(`SELECT id FROM files WHERE file_fingerprint = ?`)
              .get(fileFingerprint) as { id: number } | undefined
            if (fileRow) {
              this.db.prepare(`DELETE FROM files_body_fts WHERE rowid = ?`).run(fileRow.id)
            }
          } catch {
            // 兼容未创建 files_body_fts 表的最小单测夹具
          }

          // 4. 清除文件的标签关联
          this.db
            .prepare(
              `
            DELETE FROM file_tag_relations
            WHERE file_fingerprint = ?
          `
            )
            .run(fileFingerprint)

          // 5. [RV-03 对齐] 清理 file_video_segments 与 file_video_chunks：
          // 防止切片 completed 状态残留导致重置后调度器跳过重新分析及视频向量提取
          try {
            this.db
              .prepare(`DELETE FROM file_video_segments WHERE file_fingerprint = ?`)
              .run(fileFingerprint)
          } catch {
            // 兼容未创建 file_video_segments 表的最小单测夹具
          }
          try {
            this.db
              .prepare(`DELETE FROM file_video_chunks WHERE file_fingerprint = ?`)
              .run(fileFingerprint)
          } catch {
            // 兼容未创建 file_video_chunks 表的最小单测夹具
          }
        }

        // 6. 从分析队列中移除该项目，确保下次添加时是全新状态
        const res4 = this.db
          .prepare(
            `
          DELETE FROM analysis_queue 
          WHERE item_id = ? AND item_type = 'file'
        `
          )
          .run(actualId)

        logger.debug(
          LogCategory.DATABASE_SERVICE,
          `事务内部操作完成: workspace_files更新=${res1.changes}, analysis_queue删除=${res4.changes}`
        )
      })()

      logger.debug(LogCategory.DATABASE_SERVICE, '文件分析数据已完全清空', { filePath: actualPath })
      return vectorsToDelete
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '重置文件分析数据失败', { error, filePath })
      throw error
    }
  }

  async countAnalyzedFilesByWorkspace(workspaceId: number): Promise<number> {
    const result = this.db
      .prepare(
        'SELECT COUNT(*) as count FROM workspace_files WHERE workspace_id = ? AND is_analyzed = 1'
      )
      .get(workspaceId) as { count: number }
    return result.count
  }

  async getAnalyzedFilesByWorkspace(workspaceId: number, limit: number = 100): Promise<any[]> {
    const rows = this.db
      .prepare(
        `
      SELECT
        wf.id, wf.file_fingerprint, wf.path, wf.name, f.smart_name, f.extension, f.description, fc.quality_score
      FROM workspace_files wf
      JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
      WHERE wf.workspace_id = ? AND wf.is_analyzed = 1
      LIMIT ?
    `
      )
      .all(workspaceId, limit) as any[]

    if (rows.length === 0) return []

    // Ticket 03：彻底消灭 N+1 查询与逐行 db.prepare()
    // 按 450 分片一次性批量回查 file_tag_relations + file_tags_private，再单次调用 resolveTagDisplayNamesSSOT 组装
    const uniqueFps = Array.from(
      new Set(rows.map(r => r.file_fingerprint).filter((fp): fp is string => Boolean(fp)))
    )
    const tagsByFp = new Map<
      string,
      Array<{ id: string; ft_name: string | null; via_parent_code: string | null }>
    >()
    const allTagCodes = new Set<string>()

    if (uniqueFps.length > 0) {
      try {
        for (let i = 0; i < uniqueFps.length; i += SQLITE_IN_CHUNK_SIZE) {
          const chunk = uniqueFps.slice(i, i + SQLITE_IN_CHUNK_SIZE)
          const placeholders = chunk.map(() => '?').join(',')
          const tagRows = this.db
            .prepare(
              `
              SELECT
                ftr.file_fingerprint,
                ftr.tag_code AS id,
                ft.name AS ft_name,
                ftr.via_parent_code
              FROM file_tag_relations ftr
              LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
              WHERE ftr.file_fingerprint IN (${placeholders})
            `
            )
            .all(...chunk) as Array<{
            file_fingerprint: string
            id: string
            ft_name: string | null
            via_parent_code: string | null
          }>

          for (const tr of tagRows) {
            let arr = tagsByFp.get(tr.file_fingerprint)
            if (!arr) {
              arr = []
              tagsByFp.set(tr.file_fingerprint, arr)
            }
            arr.push(tr)
            if (tr.id) allTagCodes.add(tr.id)
          }
        }
      } catch (error) {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          '[FileQuery] 批量查询工作区已分析文件标签关系失败，降级为空数组:',
          {
            workspaceId,
            fileCount: uniqueFps.length,
            error
          }
        )
      }
    }

    const displayMap =
      allTagCodes.size > 0
        ? resolveTagDisplayNamesSSOT(this.db, Array.from(allTagCodes))
        : ({} as Record<string, string>)

    const sensitiveTagPolicy = getEditionPolicy().getSensitiveTagPolicy()

    return rows.map(row => {
      const rawTags = row.file_fingerprint ? (tagsByFp.get(row.file_fingerprint) ?? []) : []
      // 读侧敏感标签策略投影：search_free (l1_only) 过滤存量老库 L2+ 敏感子标签
      const tags = filterSensitiveTagsByPolicy(rawTags, sensitiveTagPolicy, t => ({
        tagCode: t.id,
        tagName: t.ft_name,
        viaParentCode: t.via_parent_code
      }))
      const dimensionTags = tags.map(t => ({
        tag: t.id ? (displayMap[t.id] ?? t.ft_name ?? '') : t.ft_name || '',
        dimension: dimensionForCode(t.id, t.via_parent_code || '')
      }))

      return {
        id: String(row.id),
        path: row.path,
        name: row.name,
        smartName: row.smart_name,
        extension: row.extension,
        tags: dimensionTags.map(t => t.tag),
        description: row.description,
        qualityScore: row.quality_score,
        dimensionTags
      }
    })
  }

  /**
   * 获取指定目录下的所有文件记录
   * @param dirPath 目录路径
   * @param workspaceId 工作区 ID
   * @returns 文件记录列表
   */
  async getFilesByParentPath(dirPath: string, workspaceId: number): Promise<any[]> {
    // 1. 先查找目录 ID，且必须属于该工作区
    const dirRecord = this.db
      .prepare('SELECT id FROM workspace_directories WHERE path = ? AND workspace_id = ?')
      .get(dirPath, workspaceId) as { id: number } | undefined

    if (!dirRecord) {
      return []
    }

    // 2. 直接通过 directory_id 查询，利用 idx_workspace_files_dir_state_mtime 复合索引左前缀
    const rows = this.db
      .prepare(
        `
      SELECT
        wf.id,
        wf.path,
        wf.name,
        wf.is_analyzed,
        wf.status,
        wf.last_analyzed_at,
        wf.thumbnail_path,
        wf.modified_at,
        wf.accessed_at,
        f.smart_name,
        f.size,
        f.extension,
        f.file_group,
        f.description,
        f.is_hit,
        f.last_hit_at,
        fc.quality_score,
        fc.quality_confidence
      FROM workspace_files wf
      LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
      LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint
      WHERE wf.directory_id = ? AND wf.workspace_id = ?
      ORDER BY wf.name ASC
    `
      )
      .all(dirRecord.id, workspaceId) as any[]

    return rows.map(row => {
      const normalizedExt = normalizeFileExtension(row.extension || row.path || '')
      return {
        id: row.id,
        status: row.status ?? 1,
        path: row.path,
        name: row.name,
        smartName: row.smart_name,
        size: row.size,
        extension: normalizedExt,
        fileGroup: row.file_group ?? undefined,
        isAnalyzed: row.is_analyzed === 1,
        lastAnalyzedAt: row.last_analyzed_at ? new Date(row.last_analyzed_at) : undefined,
        thumbnailPath: row.thumbnail_path,
        modifiedAt: new Date(row.modified_at),
        accessedAt: row.accessed_at ? new Date(row.accessed_at) : undefined,
        qualityScore: row.quality_score,
        qualityConfidence: row.quality_confidence,
        description: row.description,
        isHit: row.is_hit === 1,
        lastHitAt: row.last_hit_at ? new Date(row.last_hit_at) : undefined
      }
    })
  }

  /**
   * 将指定文件标记为「已分析完成」。
   *
   * 使用场景：分析管道在某个阶段提前结束（例如并行流水线运行中把分析模式切换为
   * simple，GPU 消费者不再执行 AI 阶段），但文件其实已满足当前模式的完成条件。
   * 此前这类路径只更新了分析队列状态，未落库 is_analyzed，
   * 导致「队列显示已完成、已分析页面却不统计该文件」的状态错位。
   *
   * 幂等：重复调用不会产生副作用。
   *
   * @param workspaceId 工作区 ID
   * @param filePath    文件的绝对路径
   * @returns 实际被更新的记录数（0 表示文件不存在或本就已标记）
   */
  async markFileAnalyzed(workspaceId: number, filePath: string): Promise<number> {
    try {
      const result = this.db
        .prepare(
          `
          UPDATE workspace_files
          SET is_analyzed = 1,
              status = 1,
              last_analyzed_at = COALESCE(last_analyzed_at, ?)
          WHERE workspace_id = ? AND path = ? AND (is_analyzed IS NULL OR is_analyzed = 0 OR status = 0)
        `
        )
        .run(new Date().toISOString(), workspaceId, filePath)

      if (result.changes > 0) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[FileDao] 补齐已分析标记: ${filePath}（受影响 ${result.changes} 行）`
        )
      }
      return result.changes
    } catch (error) {
      logger.error(LogCategory.ANALYSIS_QUEUE, `[FileDao] 补齐已分析标记失败: ${filePath}`, error)
      return 0
    }
  }

  async updateAnalysisStage(fileFingerprint: string, stage: number): Promise<void> {
    try {
      // Ticket 03：SQLite >= 3.43 原生 JSON UPSERT 快路径（零往返 SELECT），
      // analysis_stats IS NULL 或合法 JSON 对象直接原子写入；仅当损坏或非对象 JSON 导致 changes === 0 时回落修复路径。
      const fastRes = this.db
        .prepare(
          `
          INSERT INTO file_contents (file_fingerprint, analysis_stats)
          VALUES (?, json_object('analysis_stage', ?))
          ON CONFLICT(file_fingerprint) DO UPDATE SET
            analysis_stats = json_set(COALESCE(analysis_stats, '{}'), '$.analysis_stage', ?)
          WHERE analysis_stats IS NULL
             OR CASE WHEN json_valid(analysis_stats) THEN json_type(analysis_stats) = 'object' ELSE 0 END
        `
        )
        .run(fileFingerprint, stage, stage)

      if (fastRes.changes === 0) {
        this.db.transaction(() => {
          const row = this.db
            .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
            .get(fileFingerprint) as { analysis_stats?: string } | undefined

          let stats: any = {}
          if (row?.analysis_stats) {
            try {
              const parsed = JSON.parse(row.analysis_stats)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                stats = parsed
              } else {
                logger.warn(
                  LogCategory.DATABASE_SERVICE,
                  `[updateAnalysisStage] 检测到非对象 analysis_stats，重置但保留阶段写入: fp=${fileFingerprint}`
                )
              }
            } catch (e) {
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                `[updateAnalysisStage] 解析 analysis_stats 失败: fp=${fileFingerprint}`,
                e
              )
              stats = {}
            }
          }
          stats.analysis_stage = stage

          if (row !== undefined) {
            this.db
              .prepare('UPDATE file_contents SET analysis_stats = ? WHERE file_fingerprint = ?')
              .run(JSON.stringify(stats), fileFingerprint)
          } else {
            this.db
              .prepare('INSERT INTO file_contents (file_fingerprint, analysis_stats) VALUES (?, ?)')
              .run(fileFingerprint, JSON.stringify(stats))
          }
        })()
      }

      logger.debug(
        LogCategory.DATABASE_SERVICE,
        `已更新 file_contents.analysis_stats.analysis_stage 为 ${stage}: ${fileFingerprint}`
      )
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '更新 analysis_stage 失败', {
        error,
        fileFingerprint,
        stage
      })
    }
  }

  async updateAnalysisStageAndQuality(
    fileFingerprint: string,
    stage: number,
    qualityData?: {
      qualityScore?: number | null
      qualityConfidence?: number | null
      qualityReasoning?: string | null
      qualityCriteria?: any | null
    }
  ): Promise<void> {
    try {
      const updateClauses: string[] = [
        `analysis_stats = json_set(COALESCE(analysis_stats, '{}'), '$.analysis_stage', ?)`
      ]
      const updateParams: any[] = [stage]

      if (qualityData?.qualityScore !== undefined) {
        updateClauses.push('quality_score = excluded.quality_score')
      }
      if (qualityData?.qualityConfidence !== undefined) {
        updateClauses.push('quality_confidence = excluded.quality_confidence')
      }
      if (qualityData?.qualityReasoning !== undefined) {
        updateClauses.push('quality_reasoning = excluded.quality_reasoning')
      }
      if (qualityData?.qualityCriteria !== undefined) {
        updateClauses.push('quality_criteria = excluded.quality_criteria')
      }

      const serializedCriteria =
        qualityData?.qualityCriteria === undefined || qualityData.qualityCriteria === null
          ? null
          : JSON.stringify(qualityData.qualityCriteria)

      const fastRes = this.db
        .prepare(
          `
          INSERT INTO file_contents (
            file_fingerprint, quality_score, quality_confidence, quality_reasoning, quality_criteria, analysis_stats
          ) VALUES (?, ?, ?, ?, ?, json_object('analysis_stage', ?))
          ON CONFLICT(file_fingerprint) DO UPDATE SET
            ${updateClauses.join(', ')}
          WHERE analysis_stats IS NULL
             OR CASE WHEN json_valid(analysis_stats) THEN json_type(analysis_stats) = 'object' ELSE 0 END
        `
        )
        .run(
          fileFingerprint,
          qualityData?.qualityScore ?? null,
          qualityData?.qualityConfidence ?? null,
          qualityData?.qualityReasoning ?? null,
          serializedCriteria,
          stage,
          ...updateParams
        )

      if (fastRes.changes === 0) {
        this.db.transaction(() => {
          const row = this.db
            .prepare('SELECT analysis_stats FROM file_contents WHERE file_fingerprint = ?')
            .get(fileFingerprint) as { analysis_stats?: string } | undefined

          let stats: any = {}
          if (row?.analysis_stats) {
            try {
              const parsed = JSON.parse(row.analysis_stats)
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                stats = parsed
              } else {
                logger.warn(
                  LogCategory.DATABASE_SERVICE,
                  `[updateAnalysisStage] 检测到非对象 analysis_stats，重置但保留阶段写入: fp=${fileFingerprint}`
                )
              }
            } catch (e) {
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                `[updateAnalysisStage] 解析 analysis_stats 失败: fp=${fileFingerprint}`,
                e
              )
              stats = {}
            }
          }
          stats.analysis_stage = stage

          if (row !== undefined) {
            const setClauses: string[] = []
            const bindParams: any[] = []

            if (qualityData?.qualityScore !== undefined) {
              setClauses.push('quality_score = ?')
              bindParams.push(qualityData.qualityScore)
            }
            if (qualityData?.qualityConfidence !== undefined) {
              setClauses.push('quality_confidence = ?')
              bindParams.push(qualityData.qualityConfidence)
            }
            if (qualityData?.qualityReasoning !== undefined) {
              setClauses.push('quality_reasoning = ?')
              bindParams.push(qualityData.qualityReasoning)
            }
            if (qualityData?.qualityCriteria !== undefined) {
              setClauses.push('quality_criteria = ?')
              bindParams.push(
                qualityData.qualityCriteria === null
                  ? null
                  : JSON.stringify(qualityData.qualityCriteria)
              )
            }
            setClauses.push('analysis_stats = ?')
            bindParams.push(JSON.stringify(stats))

            bindParams.push(fileFingerprint)

            this.db
              .prepare(
                `UPDATE file_contents SET ${setClauses.join(', ')} WHERE file_fingerprint = ?`
              )
              .run(...bindParams)
          } else {
            this.db
              .prepare(
                `
                INSERT INTO file_contents (
                  file_fingerprint, quality_score, quality_confidence, quality_reasoning, quality_criteria, analysis_stats
                ) VALUES (?, ?, ?, ?, ?, ?)
              `
              )
              .run(
                fileFingerprint,
                qualityData?.qualityScore ?? null,
                qualityData?.qualityConfidence ?? null,
                qualityData?.qualityReasoning ?? null,
                serializedCriteria,
                JSON.stringify(stats)
              )
          }
        })()
      }

      logger.debug(
        LogCategory.DATABASE_SERVICE,
        `已更新 file_contents.analysis_stats.analysis_stage 为 ${stage}: ${fileFingerprint}`
      )
    } catch (error) {
      logger.error(LogCategory.DATABASE_SERVICE, '更新 analysis_stage 失败', {
        error,
        fileFingerprint,
        stage
      })
    }
  }
}
