import { DuplicateDetectionOptions } from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import { databaseService } from '../../database'
import { escapeLikePattern, SQLITE_IN_CHUNK_SIZE } from '../../database/dao/file-dao/shared'
import { decompressTextAsync } from '../../../utils/text-compressor'

/** 查重正文 / EXIF 异步解压微批上限（避免单次长时间占用主线程事件循环） */
export const DUPLICATE_CONTENT_BATCH_SIZE = 30

function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/**
 * 从数据库查询待查重文件的轻元数据（预筛阶段零 BLOB 读取）：
 * - 对 options.fileIds 按 450 条分片，消除 SQLite 999 变量上限崩溃；
 * - 不拉取 fc.content / fc.exif 大 BLOB，亦不引用不存在的 resolution 列；
 * - 目录前缀 LIKE 统一转义 | / % / _ 并附带 ESCAPE '|'。
 */
export async function getTargetFilesFromDb(options: DuplicateDetectionOptions): Promise<any[]> {
  await databaseService.ensureInitialized()
  const db = databaseService.db
  if (!db) return []

  try {
    const baseQuery = `
        SELECT wf.id, wf.path, wf.name, f.size as size, wf.file_fingerprint as fingerprint,
               wf.modified_at as modifiedAt, fc.quality_score as qualityScore,
               wf.thumbnail_path as thumbnailPath
        FROM workspace_files wf
        LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
        LEFT JOIN file_contents fc ON wf.file_fingerprint = fc.file_fingerprint
      `
    let rows: any[] = []

    if (options.fileIds && options.fileIds.length > 0) {
      const uniqueIds = Array.from(new Set(options.fileIds))
      for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE)
        const placeholders = chunk.map(() => '?').join(',')
        const chunkRows = db.prepare(`${baseQuery} WHERE wf.id IN (${placeholders})`).all(...chunk)
        rows.push(...chunkRows)
      }
    } else if (options.workspaceDirectoryPath) {
      const escapedPrefix = escapeLikePattern(options.workspaceDirectoryPath)
      rows = db.prepare(`${baseQuery} WHERE wf.path LIKE ? ESCAPE '|'`).all(`${escapedPrefix}%`)
    } else {
      rows = db.prepare(baseQuery).all()
    }

    return rows
  } catch (err) {
    logger.error(LogCategory.DATABASE_SERVICE, '查询查重目标文件数据库元数据失败:', err)
    return []
  }
}

/**
 * 按需分批异步加载并解压 file_contents.content（仅当启用 text_simhash 策略时调用）。
 * 每批 <= 30 条查询并异步解压，批间让出事件循环防止主线程阻塞。
 */
export async function loadDuplicateContentsBatch(
  fingerprints: string[]
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  const uniqueFps = Array.from(new Set(fingerprints.filter(Boolean)))
  if (uniqueFps.length === 0) return result

  await databaseService.ensureInitialized()
  const db = databaseService.db
  if (!db) return result

  try {
    for (let i = 0; i < uniqueFps.length; i += DUPLICATE_CONTENT_BATCH_SIZE) {
      const batch = uniqueFps.slice(i, i + DUPLICATE_CONTENT_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT file_fingerprint AS fingerprint, content
           FROM file_contents
           WHERE file_fingerprint IN (${placeholders}) AND content IS NOT NULL`
        )
        .all(...batch) as Array<{ fingerprint: string; content: Buffer | string | null }>

      for (const row of rows) {
        const text = await decompressTextAsync(row.content)
        if (text) {
          result.set(row.fingerprint, text)
        }
      }

      if (i + DUPLICATE_CONTENT_BATCH_SIZE < uniqueFps.length) {
        await yieldToEventLoop()
      }
    }
  } catch (err) {
    logger.warn(LogCategory.DATABASE_SERVICE, '按需分批加载查重正文内容失败:', err)
  }

  return result
}

/**
 * 候选组产出后按 450 分片回查并异步解压 file_contents.exif，补齐 resolution / duration。
 * 预筛阶段零 BLOB 解压，仅对最终成组文件回表。
 */
export async function loadDuplicateExifMetadataBatch(
  fingerprints: string[]
): Promise<Map<string, { resolution?: string; duration?: number }>> {
  const result = new Map<string, { resolution?: string; duration?: number }>()
  const uniqueFps = Array.from(new Set(fingerprints.filter(Boolean)))
  if (uniqueFps.length === 0) return result

  await databaseService.ensureInitialized()
  const db = databaseService.db
  if (!db) return result

  try {
    const rawRows: Array<{ fingerprint: string; exif: Buffer | string | null }> = []
    for (let i = 0; i < uniqueFps.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueFps.slice(i, i + SQLITE_IN_CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(',')
      const chunkRows = db
        .prepare(
          `SELECT file_fingerprint AS fingerprint, exif
           FROM file_contents
           WHERE file_fingerprint IN (${placeholders}) AND exif IS NOT NULL`
        )
        .all(...chunk) as Array<{ fingerprint: string; exif: Buffer | string | null }>
      rawRows.push(...chunkRows)
    }

    for (let i = 0; i < rawRows.length; i += DUPLICATE_CONTENT_BATCH_SIZE) {
      const batch = rawRows.slice(i, i + DUPLICATE_CONTENT_BATCH_SIZE)
      for (const row of batch) {
        const jsonText = await decompressTextAsync(row.exif)
        if (!jsonText) continue
        try {
          const meta = JSON.parse(jsonText) as Record<string, any>
          if (meta && typeof meta === 'object') {
            const resolution = meta.resolution || meta.dimensions
            const duration = meta.duration
            if (resolution !== undefined || duration !== undefined) {
              result.set(row.fingerprint, { resolution, duration })
            }
          }
        } catch (parseErr) {
          logger.warn(LogCategory.DATABASE_SERVICE, '解析查重候选文件 EXIF JSON 失败:', {
            fingerprint: row.fingerprint,
            error: parseErr
          })
        }
      }

      if (i + DUPLICATE_CONTENT_BATCH_SIZE < rawRows.length) {
        await yieldToEventLoop()
      }
    }
  } catch (err) {
    logger.warn(LogCategory.DATABASE_SERVICE, '按需分批加载查重候选文件 EXIF 元数据失败:', err)
  }

  return result
}
