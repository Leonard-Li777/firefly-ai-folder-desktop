import fs from 'node:fs'
import path from 'node:path'
import {
  LogCategory,
  logger,
  getCanonicalConceptName,
  normalizeLangCode,
  normalizeFileExtension,
  isTagProvenanceGroup,
  isTagAdmissible,
  getFileCategory,
  resolveRuntimeMaterializedPath,
  ensureTagPath
} from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { ConfigDbManager } from '../../config/config-db-manager'
import { databaseService } from '../../database/database-service'
import { decompressText } from '../../../utils/text-compressor'
import { sanitizePureFileExif, readPerceptionFromContentMeta } from '../../../utils/exif-sanitizer'
import { queueFtsSync } from '../fts-sync-hooks'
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
    const isZh = targetLocale.toLowerCase().startsWith('zh')

    const dimensionTags: Record<string, string> = {
      ...(dimResult?.dimensionTags || (dimResult?.dimensions ? dimResult.dimensions : {}))
    }
    tagsRows.forEach(tr => {
      let name = tr.name || ''
      if (!name && tr.tag_code) {
        if (isZh) {
          name = getCanonicalConceptName(tr.tag_code) || ''
        }
        if (!name) {
          const map = databaseService.resolveTagDisplayNames([tr.tag_code], targetLocale)
          name = map[tr.tag_code] || ''
        }
        if (!name || name === tr.tag_code) {
          const parts = tr.tag_code.split('.')
          name = parts[parts.length - 1] || tr.tag_code
        }
      }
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
          ? tagsRows.map(tr => ({ dimensionName: tr.dimension_code, tagValue: tr.name }))
          : dimResult?.tags || [],
      dimensionTags,
      metadata: processResult?.metadata,
      author: processResult?.author || processResult?.metadata?.author,
      language: processResult?.language || processResult?.metadata?.language
    }

    const rendered = NamingDSLEngine.renderTemplate(template, fileRenameContext, 1, true)
    if (rendered && rendered.trim()) {
      const dotExt = origExt.startsWith('.') ? origExt : origExt ? `.${origExt}` : ''
      let finalTemplatedName = rendered.trim()
      if (dotExt && !finalTemplatedName.toLowerCase().endsWith(dotExt.toLowerCase())) {
        finalTemplatedName = `${finalTemplatedName}${dotExt}`
      }
      db.prepare(
        'UPDATE files SET smart_name = ?, smart_name_template_source = ?, modified_at = CURRENT_TIMESTAMP WHERE file_fingerprint = ?'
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

export async function applyMockResultImpl(
  mockDataRef: { current: any },
  itemId: number,
  filePath: string,
  workspaceId: number,
  host: Pick<FileProcessorHost, 'getCachedIgnoreRules' | 'updateItemStatus'>
): Promise<boolean> {
  const mockJsonPath = process.env.TEST_MOCK_JSON_PATH!
  const fileName = path.basename(filePath)
  try {
    if (!mockDataRef.current) {
      let rawMock: string
      try {
        rawMock = await fs.promises.readFile(mockJsonPath, 'utf-8')
      } catch (err: any) {
        if (err?.code === 'ENOENT') return false
        throw err
      }
      mockDataRef.current = JSON.parse(rawMock)
    }

    const mockWorkspaceFile = mockDataRef.current.workspace_files.find(
      (f: any) =>
        f.name &&
        f.name.toLowerCase() === fileName.toLowerCase() &&
        (f.is_analyzed === 1 || f.is_analyzed === true)
    )
    if (!mockWorkspaceFile) return false

    const fingerprint = mockWorkspaceFile.file_fingerprint
    const fileData = mockDataRef.current.files.find((f: any) => f.file_fingerprint === fingerprint)
    if (!fileData) return false

    const db = databaseService.db!
    const directoryId = await databaseService.addDirectory(path.dirname(filePath), workspaceId)

    const now = new Date().toISOString()

    db.prepare(
      `
        INSERT INTO files (file_fingerprint, smart_name, description, size, extension, file_group, author, language, created_at, modified_at, accessed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET
          smart_name = COALESCE(excluded.smart_name, smart_name),
          description = COALESCE(excluded.description, description)
      `
    ).run(
      fingerprint,
      fileData.smart_name || fileName,
      fileData.description || '',
      fileData.size || 0,
      normalizeFileExtension(fileData.type || fileData.extension || fileName),
      fileData.category ? JSON.stringify(fileData.category) : null,
      fileData.author || '',
      normalizeLangCode(fileData.language),
      now,
      now,
      now
    )

    db.prepare(
      `
        INSERT INTO file_contents (file_fingerprint, quality_score)
        VALUES (?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET quality_score = COALESCE(excluded.quality_score, quality_score)
      `
    ).run(fingerprint, fileData.quality_score || 5)

    db.prepare(
      `
        INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, last_analyzed_at, created_at, modified_at, accessed_at, file_size, mtime_ms, is_ignored)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, path) DO UPDATE SET is_analyzed = 1, file_fingerprint = excluded.file_fingerprint, last_analyzed_at = ?, modified_at = ?, file_size = excluded.file_size, mtime_ms = excluded.mtime_ms, is_ignored = excluded.is_ignored
      `
    ).run(
      fingerprint,
      workspaceId,
      directoryId,
      filePath,
      fileName,
      now,
      now,
      now,
      now,
      fileData.size || 0,
      0,
      shouldIgnoreFile(filePath, fileName, host.getCachedIgnoreRules()) ? 1 : 0,
      now,
      now
    )

    const mockTagsList = mockDataRef.current.file_tags_private || mockDataRef.current.file_tags
    if (mockDataRef.current.file_tag_relations && mockTagsList) {
      // 清理该文件的所有旧标签关联，避免多次 mock 累积过期数据
      db.prepare('DELETE FROM file_tag_relations WHERE file_fingerprint = ?').run(fingerprint)

      const relations = mockDataRef.current.file_tag_relations.filter(
        (r: any) => r.file_fingerprint === fingerprint
      )
      for (const rel of relations) {
        const tag = mockTagsList.find(
          (t: any) =>
            (t.code && t.code === rel.tag_code) ||
            (t.id !== undefined && rel.tag_id !== undefined && t.id === rel.tag_id)
        )
        if (tag) {
          const tagCode = tag.code || `user.${tag.name}`
          const viaParentCode = rel.via_parent_code || ''
          // mock 回灌须显式携带 tag_group，否则落 DEFAULT '' 不进属性面板分组视图；
          // 夹具未声明分组时按分析引擎产出归 'ai'（勿依赖 insertTagToDb 的 'fact' 缺省）
          const mockGroup = isTagProvenanceGroup(rel.tag_group) ? rel.tag_group : 'ai'

          // (PRD-0057 S4 / GH #714) 旁路闸门：mock 回灌准入裁决。
          // 传入维度名黑名单激活 R-G2-07 按名拒绝：AI 误将维度名（如「作者」）作为内容标签时拦截。
          const verdict = isTagAdmissible({
            name: tag.name,
            tagGroup: mockGroup,
            dimensionNames: ConfigDbManager.getInstance().getDimensionNameBlacklist()
          })
          if (verdict.outcome === 'rejected') {
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[tag-admissibility] ${verdict.rule} 拒绝 mock 标签入库: "${tag.name}" (${verdict.reason})`
            )
            continue
          }

          // 严格遵守 A/B 分离，file_tags_private.parent_codes 保留标签自身的稳定拓扑声明（若夹具已声明），
          // 严禁将单次标注关系的 viaParentCode 反向灌入 file_tags_private.parent_codes
          const tagParentCodes = tag.parent_codes || '[]'
          db.prepare(
            'INSERT OR IGNORE INTO file_tags_private (code, name, parent_codes) VALUES (?, ?, ?)'
          ).run(tagCode, tag.name, tagParentCodes)

          // 运行时计算并记录整个链路的父级到 code_path 和 name_path
          const relCodePath =
            typeof rel.code_path === 'string' && rel.code_path.trim() ? rel.code_path.trim() : ''
          const relNamePath =
            typeof rel.name_path === 'string' && rel.name_path.trim() ? rel.name_path.trim() : ''

          const fileCat = getFileCategory(filePath)
          const topologyContext = {
            category: fileCat,
            fileCategory: fileCat,
            filePath
          }

          const materialized = resolveRuntimeMaterializedPath({
            db,
            tagCode,
            viaParentCode,
            tagName: tag.name,
            existingCodePath: relCodePath,
            existingNamePath: relNamePath,
            context: topologyContext
          })

          if (!materialized.codePath) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[file-processor] 夹具标签不符合媒体领域门控，已拦截丢弃: tag=${tagCode}, via=${viaParentCode}, file=${filePath}`
            )
            continue
          }

          const finalCodePath = materialized.codePath

          // 模型 B：先经唯一收口 ensureTagPath 取 path_id（带末段一致校验）；非法 code_path 按契约 warn + 记 CONSTRAINT 后跳过
          let pathId: number
          try {
            pathId = ensureTagPath(db, finalCodePath, tagCode)
          } catch (err) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[file-processor][CONSTRAINT] mock 标签非法 code_path，跳过: tag=${tagCode}, codePath=${finalCodePath}, error=${err instanceof Error ? err.message : String(err)}`
            )
            continue
          }
          const nowMs = Date.now()
          db.prepare(
            `INSERT OR IGNORE INTO file_tag_relations (
                 file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at, meta
               ) VALUES (?, ?, ?, ?, ?, 1.0, 'rule', 0, ?, ?, '{}')`
          ).run(fingerprint, tagCode, viaParentCode, pathId, mockGroup, nowMs, nowMs)
        }
      }
    }

    queueFtsSync(fingerprint)

    host.updateItemStatus(itemId, 'completed', 100)
    return true
  } catch (err) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[file-processor] applyMockResult skipped: ${err instanceof Error ? err.message : String(err)}`
    )
    return false
  }
}
