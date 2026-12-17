import fs from 'node:fs'
import path from 'node:path'
import { CONTROLLED_CONCEPTS, LogCategory, logger, normalizeFileExtension } from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { databaseService } from '../../database/database-service'
import {
  ensureSmartNameExtension,
  resolveUniqueSmartNameWithDb
} from '../../database/dao/file-dao/smart-name-unique'
import { decompressText } from '../../../utils/text-compressor'
import { sanitizePureFileExif, readPerceptionFromContentMeta } from '../../../utils/exif-sanitizer'
import { NamingDSLEngine } from '../../filesystem/naming-dsl-engine'
import { shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import type { FileProcessorHost } from './stage-shared'

export function getExistingBasicData(
  db: any,
  fingerprint: string,
  workspaceId: number,
  filePath: string
): {
  category?: any
  thumbnailPath?: string
  metadata?: any
  perception?: Record<string, any>
  content?: string
  ocr?: string
  lrc?: string
  asr?: string
} {
  const result: {
    category?: any
    thumbnailPath?: string
    metadata?: any
    perception?: Record<string, any>
    content?: string
    ocr?: string
    lrc?: string
    asr?: string
  } = {}

  try {
    // 1. 获取 file_group (files 表)
    const fileRow = db
      .prepare('SELECT file_group FROM files WHERE file_fingerprint = ?')
      .get(fingerprint) as { file_group?: string } | undefined

    if (fileRow?.file_group) {
      try {
        result.category = JSON.parse(fileRow.file_group)
      } catch (e) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[复用数据] 解析 file_group JSON 失败: ${fingerprint}`
        )
      }
    }

    // 2. 获取 thumbnailPath (workspace_files 表)
    const wsFileRow = db
      .prepare(
        'SELECT thumbnail_path FROM workspace_files WHERE workspace_id = ? AND path = ? AND file_fingerprint = ?'
      )
      .get(workspaceId, filePath, fingerprint) as { thumbnail_path?: string } | undefined

    if (wsFileRow?.thumbnail_path) {
      result.thumbnailPath = wsFileRow.thumbnail_path
    }

    // 3. 获取 metadata (纯 exif), perception (file_contents.meta.perception), content, ocr, lrc, asr (file_contents 表)
    const contentRow = db
      .prepare(
        'SELECT exif, meta, content, ocr, lrc, asr FROM file_contents WHERE file_fingerprint = ?'
      )
      .get(fingerprint) as
      | {
          exif?: string
          meta?: string
          content?: string
          ocr?: string
          lrc?: string
          asr?: string
        }
      | undefined

    if (contentRow) {
      if (contentRow.exif) {
        try {
          // exif 列是 BLOB（compressText 压缩），需先解压再 JSON.parse；强制剥离任何历史残留的分析产物字段
          const exifText = decompressText(contentRow.exif as unknown as Buffer | string)
          result.metadata = sanitizePureFileExif(JSON.parse(exifText)) || {}
        } catch (e) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[复用数据] 解析 metadata JSON 失败: ${fingerprint}`
          )
        }
      }
      if (contentRow.meta) {
        const perception = readPerceptionFromContentMeta(contentRow.meta)
        if (Object.keys(perception).length > 0) {
          result.perception = perception
        }
      }
      if (contentRow.content) {
        // content 列是 BLOB（compressText 压缩），需解压还原为字符串
        result.content = decompressText(contentRow.content as unknown as Buffer | string)
      }
      if (contentRow.ocr) {
        result.ocr = decompressText(contentRow.ocr as unknown as Buffer | string)
      }
      if (contentRow.lrc) {
        result.lrc = decompressText(contentRow.lrc as unknown as Buffer | string)
      }
      if (contentRow.asr) {
        result.asr = decompressText(contentRow.asr as unknown as Buffer | string)
      }
    }
  } catch (error) {
    logger.error(LogCategory.ANALYSIS_QUEUE, `[复用数据] 查询数据库失败: ${fingerprint}`, error)
  }

  return result
}

export async function resolveEffectiveDirectoryContextForInference(
  parentDir: string,
  options?: {
    filePath?: string
    magikaCategory?: any
    supportsComplexContextExamples?: boolean
    cloudAllowFilenameSharing?: boolean
    workspaceRootPath?: string | null
    locale?: string
    db?: any
  }
): Promise<import('@firefly/types').EffectiveDirectoryInferenceContext> {
  const db = options?.db ?? databaseService.db

  // S2 入口 isUnit 硬守卫：最小单元保持既有独立定性通道不回归，严禁注入普通目录锚点
  if (db) {
    try {
      const unitRow = db
        .prepare('SELECT id FROM file_units WHERE path = ? COLLATE NOCASE LIMIT 1')
        .get(parentDir) as { id: number } | undefined
      if (unitRow) {
        return {
          effectiveConfig: null,
          anchor: null,
          isUnit: true
        }
      }
    } catch {
      // 查询失败不阻断正常路径
    }
  }

  let effectiveConfig: import('@firefly/types').DirectoryContextAnalysis | null = null
  try {
    const { directoryContextService } = await import('../../../main/state')
    effectiveConfig =
      (await directoryContextService?.getEffectiveDirectoryConfig(parentDir)) ?? null
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[目录上下文] 解析有效继承配置失败（仍产出目录语境锚点）: ${parentDir}`,
      err
    )
  }

  // ADR-0086：彻底删除对 host.analyzeDirectoryContext 的同步 LLM 调用；
  // 对普通目录恒返回 { effectiveConfig, anchor }（无规则时 effectiveConfig 可为 null，anchor 恒产出）。
  const { directoryContextAnchorService } =
    await import('../../filesystem/directory-context-anchor-service')
  const anchor = directoryContextAnchorService.resolveDirectoryContextAnchor({
    dirPath: parentDir,
    filePath: options?.filePath || parentDir,
    db,
    magikaCategory: options?.magikaCategory,
    effectiveConfig,
    supportsComplexContextExamples: options?.supportsComplexContextExamples,
    cloudAllowFilenameSharing: options?.cloudAllowFilenameSharing,
    workspaceRootPath: options?.workspaceRootPath,
    locale: options?.locale
  })

  return {
    effectiveConfig,
    anchor,
    isUnit: false
  }
}

export async function applyEffectiveNamingTemplatePostReconciliation(params: {
  db: any
  fileFingerprint: string
  filePath: string
  coreSmartName: string
  origExt: string
  stats: { size?: number; mtime?: Date; birthtime?: Date }
  processResult: any
  dimResult: any
  fallbackDirectoryContext?: any
}): Promise<void> {
  const {
    db,
    fileFingerprint,
    filePath,
    coreSmartName,
    origExt,
    stats,
    processResult,
    dimResult,
    fallbackDirectoryContext
  } = params

  try {
    const parentDir = path.dirname(filePath)
    const { directoryContextService } = await import('../../../main/state')
    const effectiveDirConfig =
      (await directoryContextService?.getEffectiveDirectoryConfig(parentDir)) ||
      fallbackDirectoryContext
    const template = effectiveDirConfig?.namingTemplate?.trim()
    if (!template) return

    // 从数据库读取刚刚仲裁落库的完整标签集合（包含 CPU 事实标签如文件类型/设备型号 + AI 标签）
    const tagsRows = db
      .prepare(
        `
          SELECT
            ft.name,
            ftr.tag_code,
            COALESCE(NULLIF(ftr.via_parent_code, ''), ftr.tag_code) as dimension_code
          FROM file_tag_relations ftr
          LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
          WHERE ftr.file_fingerprint = ?
        `
      )
      .all(fileFingerprint) as Array<{
      name: string | null
      tag_code: string
      dimension_code: string
    }>

    const targetLocale =
      ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'

    const dimensionTags: Record<string, string> = {
      ...(dimResult?.dimensionTags || (dimResult?.dimensions ? dimResult.dimensions : {}))
    }
    const displayNameMap =
      tagsRows.length > 0
        ? databaseService.resolveTagDisplayNames(
            tagsRows.map(tr => tr.tag_code),
            targetLocale
          )
        : {}
    tagsRows.forEach(tr => {
      const name = displayNameMap[tr.tag_code] || tr.name || ''
      if (tr.dimension_code && name) {
        dimensionTags[tr.dimension_code] = name
      }
    })

    const fileRenameContext = {
      id: 0,
      path: filePath,
      name: path.basename(filePath),
      smartName: coreSmartName,
      rawSmartName: coreSmartName,
      size: stats?.size,
      extension: path.extname(filePath).replace(/^\./, ''),
      modifiedAt: stats?.mtime,
      createdAt: stats?.birthtime,
      qualityScore: processResult?.qualityScore,
      tags:
        tagsRows.length > 0
          ? tagsRows.map(tr => ({
              dimensionName: tr.dimension_code,
              tagValue: displayNameMap[tr.tag_code] || tr.name || ''
            }))
          : dimResult?.tags || [],
      dimensionTags,
      metadata: processResult?.metadata,
      author: processResult?.author || processResult?.metadata?.author,
      language: processResult?.language || processResult?.metadata?.language
    }

    const rendered = NamingDSLEngine.renderTemplate(template, fileRenameContext, 1, true)
    if (rendered && rendered.trim()) {
      const normalizedTemplatedName = ensureSmartNameExtension(
        rendered,
        origExt,
        path.basename(filePath)
      )
      const wsRow = db
        .prepare(`SELECT workspace_id FROM workspace_files WHERE file_fingerprint = ? LIMIT 1`)
        .get(fileFingerprint) as { workspace_id?: number } | undefined
      const finalTemplatedName =
        wsRow?.workspace_id != null
          ? resolveUniqueSmartNameWithDb(
              db,
              normalizedTemplatedName,
              fileFingerprint,
              wsRow.workspace_id
            )
          : normalizedTemplatedName
      db.prepare(
        `UPDATE files
         SET smart_name = ?, smart_name_template_source = ?, modified_at = CURRENT_TIMESTAMP
         WHERE file_fingerprint = ? AND COALESCE(smart_name_source, '') != 'user'`
      ).run(finalTemplatedName, 'template', fileFingerprint)
    }
  } catch (templateErr) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[智能命名模板] 仲裁后渲染命名模板失败: ${filePath}`,
      templateErr
    )
  } finally {
    // ADR-0086：文件分析落库出口向上失效目录画像与锚点缓存（含 1000ms 防抖推送）
    try {
      const { invalidateDirectoryCaches } =
        await import('../../filesystem/directory-profile-aggregator')
      invalidateDirectoryCaches(path.dirname(filePath), 'up')
    } catch {
      // 缓存失效非致命，不阻断主流程
    }
  }
}

export function writeStage1FingerprintTx(params: {
  db: any
  fileFingerprint: string
  initialSmartName: string
  initialFileType: string
  currentStats: fs.Stats
  currentWorkspaceId: number | null | undefined
  filePath: string
}): void {
  const {
    db,
    fileFingerprint,
    initialSmartName,
    initialFileType,
    currentStats,
    currentWorkspaceId,
    filePath
  } = params
  const write = () => {
    db.prepare(
      `INSERT INTO files (file_fingerprint, smart_name, size, extension, created_at, modified_at, accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(file_fingerprint) DO UPDATE SET
         smart_name = COALESCE(files.smart_name, excluded.smart_name)`
    ).run(
      fileFingerprint,
      initialSmartName,
      currentStats.size,
      normalizeFileExtension(initialFileType),
      new Date(currentStats.birthtime).toISOString(),
      new Date(currentStats.mtime).toISOString(),
      new Date(currentStats.atime).toISOString()
    )

    db.prepare(`INSERT OR IGNORE INTO file_contents (file_fingerprint) VALUES (?)`).run(
      fileFingerprint
    )

    const nowIso = new Date().toISOString()
    if (currentWorkspaceId != null) {
      db.prepare(
        `UPDATE workspace_files SET
          file_fingerprint = ?,
          modified_at = ?,
          accessed_at = ?
        WHERE workspace_id = ? AND path = ?`
      ).run(fileFingerprint, nowIso, nowIso, currentWorkspaceId, filePath)
    } else {
      db.prepare(
        `UPDATE workspace_files SET
          file_fingerprint = ?,
          modified_at = ?,
          accessed_at = ?
        WHERE path = ?`
      ).run(fileFingerprint, nowIso, nowIso, filePath)
    }
  }
  if (typeof db.transaction === 'function') {
    db.transaction(write)()
  } else {
    write()
  }
}

export function upsertGpuFallbackFingerprintRecords(params: {
  db: any
  fileFingerprint: string
  initialSmartName: string
  initialFileType: string
  stats: fs.Stats
  currentWorkspaceId: number
  filePath: string
  ignoreRules: ReturnType<FileProcessorHost['getCachedIgnoreRules']>
}): void {
  const {
    db,
    fileFingerprint,
    initialSmartName,
    initialFileType,
    stats,
    currentWorkspaceId,
    filePath,
    ignoreRules
  } = params
  db.prepare(
    `INSERT INTO files (file_fingerprint, smart_name, size, extension, created_at, modified_at, accessed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(file_fingerprint) DO UPDATE SET
       smart_name = COALESCE(files.smart_name, excluded.smart_name)`
  ).run(
    fileFingerprint,
    initialSmartName,
    stats.size,
    normalizeFileExtension(initialFileType),
    new Date(stats.birthtime).toISOString(),
    new Date(stats.mtime).toISOString(),
    new Date(stats.atime).toISOString()
  )
  const nowIso = new Date().toISOString()
  db.prepare(
    `INSERT INTO workspace_files (workspace_id, directory_id, path, name, file_fingerprint, is_analyzed, created_at, modified_at, accessed_at, file_size, mtime_ms, is_ignored)
     VALUES (?, (SELECT id FROM workspace_directories WHERE workspace_id = ? AND path = ?), ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, path) DO UPDATE SET
       file_fingerprint = excluded.file_fingerprint,
       modified_at = excluded.modified_at,
       accessed_at = excluded.accessed_at,
       file_size = CASE WHEN excluded.file_size = 0 THEN workspace_files.file_size ELSE excluded.file_size END,
       mtime_ms = CASE WHEN excluded.mtime_ms = 0 THEN workspace_files.mtime_ms ELSE excluded.mtime_ms END`
  ).run(
    currentWorkspaceId,
    currentWorkspaceId,
    path.dirname(filePath),
    filePath,
    path.basename(filePath),
    fileFingerprint,
    nowIso,
    nowIso,
    nowIso,
    stats?.size ?? 0,
    Math.trunc(stats?.mtimeMs ?? Date.now()),
    shouldIgnoreFile(filePath, path.basename(filePath), ignoreRules) ? 1 : 0
  )
}

export function restoreGpuStage2TagContext(
  db: any,
  fileFingerprint: string,
  persistedPerception: Record<string, any>,
  baseMetadata: Record<string, any>
): {
  existingTagRows: Array<any>
  restoredOmniPerception: Record<string, any>
} {
  let existingTagRows: Array<any> = []
  if (fileFingerprint) {
    try {
      existingTagRows = db
        .prepare(
          `
                SELECT r.tag_code, r.via_parent_code, r.tag_group, r.confidence,
                       tp.code_path, tp.depth, t.name as tag_name, t.origin_locale as origin_locale
                FROM file_tag_relations r
                JOIN tag_paths tp ON tp.path_id = r.path_id
                LEFT JOIN file_tags_private t ON r.tag_code = t.code
                WHERE r.file_fingerprint = ?
              `
        )
        .all(fileFingerprint) as Array<any>
    } catch (fetchErr) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 回捞已存在标签失败:', fetchErr)
    }
  }

  const isBaseIncomplete =
    persistedPerception.nsfw_completeness === 'partial' ||
    persistedPerception.nsfw_completeness === 'disabled'
  let fallbackRating: string | undefined
  if (!persistedPerception.content_rating && Array.isArray(existingTagRows)) {
    const existingCodes = new Set(existingTagRows.map(r => r.tag_code))
    if (existingCodes.has(CONTROLLED_CONCEPTS['R-18G'])) fallbackRating = 'R-18G'
    else if (existingCodes.has(CONTROLLED_CONCEPTS['R-18'])) fallbackRating = 'R-18'
    else if (existingCodes.has(CONTROLLED_CONCEPTS['R-15'])) fallbackRating = 'R-15'
    else if (existingCodes.has(CONTROLLED_CONCEPTS['PG-13'])) fallbackRating = 'PG-13'
    else if (!isBaseIncomplete && existingCodes.has(CONTROLLED_CONCEPTS['全年龄'])) {
      fallbackRating = '全年龄'
    }
  }

  const restoredOmniPerception: Record<string, any> = {
    ...persistedPerception,
    content_rating: persistedPerception.content_rating || fallbackRating,
    author: persistedPerception.author ?? baseMetadata?.author
  }
  return { existingTagRows, restoredOmniPerception }
}
