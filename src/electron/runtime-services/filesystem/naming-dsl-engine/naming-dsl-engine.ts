/**
 * 文件命名 DSL 引擎 — 主类（按需水合、重命名预览、批量执行与数据库回写）
 */

import * as path from 'path'
import { BatchRenamePreviewItem, BatchRenameResult } from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import { decompressJson } from '../../../utils/text-compressor'
import { t } from '@app/languages'
import {
  type FileRenameContext,
  getHydrationFromCache,
  makeNamingCacheKey,
  pickNamingMetadata,
  setHydrationToCache
} from './presets-and-cache'
import { NamingDSLEngineBase } from './template-renderer'

export class NamingDSLEngine extends NamingDSLEngineBase {
  /**
   * 按需同步水合文件元数据与质量评分（仅当模板包含 {META:...} 或 {QUALITY_SCORE} 时触发）
   * 采用微秒级 better-sqlite3 同步查询 + LRU 缓存 + 精准标量字段提取，零 OOM 隐患
   */
  public static hydrateFilesIfNeeded(
    template: string,
    files: FileRenameContext[],
    customDb?: any
  ): FileRenameContext[] {
    if (!template || !files || files.length === 0) {
      return files
    }

    const needsMeta = /\{META:/i.test(template)
    const needsQuality = /\{QUALITY_SCORE\}/i.test(template)

    if (!needsMeta && !needsQuality) {
      return files
    }

    // 寻找需要查询的水合缺失文件 ID
    const missingIds: number[] = []
    for (const f of files) {
      if (!f || !f.id) continue
      const cacheKey = makeNamingCacheKey(f)
      const cached = getHydrationFromCache(cacheKey)
      if (cached) {
        if (f.qualityScore === undefined && cached.qualityScore !== undefined) {
          f.qualityScore = cached.qualityScore
        }
        if (cached.metadata && Object.keys(cached.metadata).length > 0) {
          f.metadata = { ...(cached.metadata || {}), ...(f.metadata || {}) }
        }
      }

      const lackQuality = needsQuality && (f.qualityScore === undefined || f.qualityScore === null)
      const lackMeta = needsMeta && (!f.metadata || Object.keys(f.metadata).length === 0)

      if (lackQuality || lackMeta) {
        missingIds.push(f.id)
      }
    }

    if (missingIds.length === 0) {
      return files
    }

    // [ISS-03] 获取可用数据库连接并加固 open 状态校验
    const db = customDb
    if (!db || db.open === false || typeof db.prepare !== 'function') {
      return files
    }

    try {
      const BATCH_SIZE = 500
      for (let i = 0; i < missingIds.length; i += BATCH_SIZE) {
        const batchIds = missingIds.slice(i, i + BATCH_SIZE)
        const placeholders = batchIds.map(() => '?').join(',')
        // [ISS-07] 动态裁剪投影列：仅在需要 {META:*} 时才查询并反序列化大尺寸 exif BLOB
        const selectCols = needsMeta
          ? 'wf.id, fc.quality_score as qualityScore, fc.exif, fc.meta as contentMeta, f.meta as fileMeta'
          : 'wf.id, fc.quality_score as qualityScore'
        const sql = `
          SELECT 
            ${selectCols}
          FROM workspace_files wf
          LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
          LEFT JOIN file_contents fc ON wf.file_fingerprint = fc.file_fingerprint
          WHERE wf.id IN (${placeholders})
        `
        const rows = db.prepare(sql).all(...batchIds) as Array<{
          id: number
          qualityScore?: number
          exif?: Buffer | string
          contentMeta?: string
          fileMeta?: string
        }>

        const rowMap = new Map<number, (typeof rows)[0]>()
        for (const row of rows) {
          rowMap.set(row.id, row)
        }

        const batchIdSet = new Set(batchIds)
        for (const f of files) {
          if (!batchIdSet.has(f.id)) continue
          const cacheKey = makeNamingCacheKey(f)
          const row = rowMap.get(f.id)
          if (!row) {
            setHydrationToCache(cacheKey, {
              metadata: {}
            })
            continue
          }

          let pickedMeta: Record<string, any> = {}
          if (needsMeta) {
            let fileMetaObj: Record<string, any> = {}
            try {
              if (row.fileMeta) fileMetaObj = JSON.parse(row.fileMeta)
            } catch {
              fileMetaObj = {}
            }

            let contentMetaObj: Record<string, any> = {}
            try {
              if (row.contentMeta) contentMetaObj = JSON.parse(row.contentMeta)
            } catch {
              contentMetaObj = {}
            }

            const rawExif = decompressJson<Record<string, any>>(row.exif) || {}
            const mergedRawMeta = { ...fileMetaObj, ...contentMetaObj }
            pickedMeta = pickNamingMetadata(mergedRawMeta, rawExif)
          }

          const qScore =
            row.qualityScore !== undefined && row.qualityScore !== null
              ? row.qualityScore
              : undefined

          const prevCached = getHydrationFromCache(cacheKey)
          const mergedQ = qScore !== undefined ? qScore : prevCached?.qualityScore
          const mergedMeta = { ...(prevCached?.metadata || {}), ...pickedMeta }

          setHydrationToCache(cacheKey, {
            qualityScore: mergedQ,
            metadata: mergedMeta
          })

          if (f.qualityScore === undefined && qScore !== undefined) {
            f.qualityScore = qScore
          }
          if (needsMeta) {
            f.metadata = { ...pickedMeta, ...(f.metadata || {}) }
          }
        }
      }
    } catch (err) {
      logger.warn(LogCategory.FILE_ORGANIZATION, '按需水合更名元数据失败:', err)
    }

    return files
  }

  /**
   * 批量计算重命名预览列表（包含结构化语法高亮片段 segments）
   */
  public static generatePreview(
    template: string,
    files: FileRenameContext[],
    customDb?: any
  ): BatchRenamePreviewItem[] {
    // 1. 若模板包含 {META:...} 或 {QUALITY_SCORE}，按需同步水合
    NamingDSLEngine.hydrateFilesIfNeeded(template, files, customDb)
    const tokenRegex = /(\[[^\]]+\]|\([^\)]+\)|<[^>]+>|\{[^}]+\}|[^\s_{}\[\]\(\)<>\-]+|[\s_\-])/g
    const pieces = (template || '').match(tokenRegex) || []

    return (files || []).map((file, idx) => {
      try {
        const ext = file.extension || path.extname(file.path) || ''
        const dotExt = ext.startsWith('.') ? ext : ext ? `.${ext}` : ''
        const baseName = NamingDSLEngine.renderTemplate(template, file, idx + 1, true)
        const newName = `${baseName}${dotExt}`

        const rawExt = ext.replace(/^\./, '')
        let metaObj: Record<string, any> = {}
        if (file.metadata) {
          if (typeof file.metadata === 'string') {
            try {
              metaObj = JSON.parse(file.metadata)
            } catch {
              metaObj = {}
            }
          } else if (typeof file.metadata === 'object') {
            metaObj = { ...file.metadata }
          }
        }

        let smartNameValue =
          file.rawSmartName ||
          (file as any).raw_smart_name ||
          file.smartName ||
          (file as any).smart_name ||
          ''
        if (smartNameValue) {
          if (rawExt) {
            smartNameValue = smartNameValue.replace(new RegExp(`\\.${rawExt}$`, 'i'), '')
          }
          smartNameValue = smartNameValue.replace(/\.[a-zA-Z0-9]{1,10}$/i, '').trim()
        }

        // 构造结构化色彩渲染分段 (Segments)
        const rawSegments: Array<{
          text: string
          type: 'name' | 'date' | 'tag' | 'meta' | 'seq' | 'literal'
        }> = []

        for (const p of pieces) {
          const isToken =
            p.startsWith('{') || p.startsWith('[') || p.startsWith('(') || p.startsWith('<')
          const cat = NamingDSLEngine.getTokenCategory(p)
          if (isToken) {
            const val = NamingDSLEngine.renderTemplate(p, file, idx + 1, false)
            if (val && val.trim()) {
              rawSegments.push({ text: val, type: cat })
            }
          } else {
            rawSegments.push({ text: p, type: 'literal' })
          }
        }

        // 智能折叠与清洗 segments：
        // 1. 合并相邻的 literal 分隔符
        const mergedSegments: Array<{
          text: string
          type: 'name' | 'date' | 'tag' | 'meta' | 'seq' | 'literal'
        }> = []

        for (const seg of rawSegments) {
          if (!seg.text) continue
          const last = mergedSegments[mergedSegments.length - 1]
          if (last && last.type === 'literal' && seg.type === 'literal') {
            last.text = `${last.text}${seg.text}`
          } else {
            mergedSegments.push({ ...seg })
          }
        }

        // 2. 清理 literal 片段中的连续下划线/破折号与空格
        for (const seg of mergedSegments) {
          if (seg.type === 'literal') {
            seg.text = seg.text
              .replace(/_+/g, '_')
              .replace(/-{2,}/g, '-')
              .replace(/\s{2,}/g, ' ')
              .replace(/_\s+/g, '_')
              .replace(/\s+_/g, '_')
          }
        }

        // 3. 去除首尾的多余 literal 分隔符（如前导或尾部 _ 符号）
        while (
          mergedSegments.length > 0 &&
          mergedSegments[0].type === 'literal' &&
          /^[\s_\-]+$/.test(mergedSegments[0].text)
        ) {
          mergedSegments.shift()
        }
        while (
          mergedSegments.length > 0 &&
          mergedSegments[mergedSegments.length - 1].type === 'literal' &&
          /^[\s_\-]+$/.test(mergedSegments[mergedSegments.length - 1].text)
        ) {
          mergedSegments.pop()
        }

        // 4. 清理首部或尾部 literal 的残留边界符号
        if (mergedSegments.length > 0 && mergedSegments[0].type === 'literal') {
          mergedSegments[0].text = mergedSegments[0].text.replace(/^[\s_\-]+/, '')
          if (!mergedSegments[0].text) mergedSegments.shift()
        }
        if (
          mergedSegments.length > 0 &&
          mergedSegments[mergedSegments.length - 1].type === 'literal'
        ) {
          const lastIdx = mergedSegments.length - 1
          mergedSegments[lastIdx].text = mergedSegments[lastIdx].text.replace(/[\s_\-]+$/, '')
          if (!mergedSegments[lastIdx].text) mergedSegments.pop()
        }

        const segments = mergedSegments

        // 如果整个模板所有变量都未命中，导致 segments 没有任何实质内容时，兜底展示智能名或原文件名
        const hasContent = segments.some(s => s.type !== 'literal' && s.text.trim().length > 0)
        if (!hasContent) {
          segments.length = 0
          segments.push({ text: baseName, type: 'name' })
        }

        if (dotExt) {
          segments.push({ text: dotExt, type: 'literal' })
        }

        const origBaseName = (file.name || path.basename(file.path || ''))
          .replace(new RegExp(`\\.${rawExt}$`, 'i'), '')
          .replace(/\.[a-zA-Z0-9]{1,10}$/i, '')
          .trim()

        return {
          fileId: file.id,
          path: file.path,
          currentName: file.name,
          newName,
          rawSmartName: smartNameValue || origBaseName,
          segments,
          hasError: false
        }
      } catch (err: any) {
        return {
          fileId: file.id,
          path: file.path,
          currentName: file.name,
          newName: file.name,
          hasError: true,
          errorMessage: err?.message || t('生成新文件名异常')
        }
      }
    })
  }

  /**
   * 批量执行重命名（仅更新数据库中的智能文件名字段 smart_name 与元数据，不修改物理真实文件名与路径）
   */
  public static async executeBatchRename(
    template: string,
    files: FileRenameContext[],
    customDb?: any
  ): Promise<BatchRenameResult> {
    // 过滤只针对已分析文件执行更名
    const targetFiles = (files || []).filter(
      f => (f as any).is_analyzed !== 0 && f.isAnalyzed !== false
    )
    NamingDSLEngine.hydrateFilesIfNeeded(template, targetFiles, customDb)
    const previewList = NamingDSLEngine.generatePreview(template, targetFiles, customDb)
    let successCount = 0
    let failedCount = 0
    const items: BatchRenameResult['items'] = []
    const affectedDirs = new Set<string>()

    for (let i = 0; i < targetFiles.length; i++) {
      const file = targetFiles[i]
      const preview = previewList[i]
      if (!preview || preview.hasError) {
        failedCount++
        items.push({
          fileId: preview?.fileId ?? file.id,
          oldPath: preview?.path ?? file.path,
          newPath: preview?.path ?? file.path,
          success: false,
          error: preview?.errorMessage || t('生成新文件名异常')
        })
        continue
      }

      try {
        if (file.path) {
          affectedDirs.add(path.dirname(file.path))
        }

        // 渲染完整新智能文件名（包含扩展名后缀，直接写入 files.smart_name 字段）
        const newSmartName =
          preview.newName ||
          (preview.rawSmartName
            ? `${preview.rawSmartName}${path.extname(file.path || file.name || '')}`
            : file.name)

        // 同步更新 SQLite 中的 files.smart_name 及 file_contents.meta
        await NamingDSLEngine.updateFileSmartNameInDb(file.id, newSmartName, template)

        successCount++
        items.push({
          fileId: file.id,
          oldPath: file.path,
          newPath: file.path,
          success: true
        })
      } catch (e: any) {
        logger.error(
          LogCategory.FILE_ORGANIZATION,
          `批量更新智能文件名失败 [fileId=${file.id}]:`,
          e
        )
        failedCount++
        items.push({
          fileId: file.id,
          oldPath: file.path,
          newPath: file.path,
          success: false,
          error: e?.message || t('更新智能文件名异常')
        })
      }
    }

    // 主进程向所有窗口发送 directory-files-updated 事件以驱动各页面刷新
    try {
      const { BrowserWindow } = require('electron')
      const windows = BrowserWindow.getAllWindows()
      for (const dir of affectedDirs) {
        windows.forEach((win: any) => {
          if (!win.isDestroyed()) {
            win.webContents.send('directory-files-updated', dir)
          }
        })
      }
    } catch {
      /* ignore if in test environment or headless */
    }

    return {
      total: targetFiles.length,
      successCount,
      failedCount,
      items
    }
  }

  /**
   * 更新 SQLite 数据库中的 smart_name 与命名模板元数据（仅更改智能文件名字段，不改变物理真实文件）
   */
  private static async updateFileSmartNameInDb(
    fileId: number,
    newSmartName: string,
    namingTemplate: string
  ): Promise<void> {
    try {
      const { databaseService } = await import('../../database/database-service')
      await databaseService.ensureInitialized()
      const db = databaseService.db
      if (!db) return

      // 读取 workspace_files 表获取 file_fingerprint 与路径/名称及 is_analyzed
      const wfRow = db
        .prepare(
          `
        SELECT file_fingerprint, name, path, is_analyzed FROM workspace_files WHERE id = ?
      `
        )
        .get(fileId) as
        | { file_fingerprint: string; name: string; path: string; is_analyzed?: number }
        | undefined

      if (!wfRow || !wfRow.file_fingerprint) return

      // 严格保证：只对已分析文件（is_analyzed = 1）更新智能文件名，未分析文件直接跳过
      if (wfRow.is_analyzed !== 1) {
        logger.info(LogCategory.FILE_ORGANIZATION, `跳过未分析文件更名: fileId=${fileId}`)
        return
      }

      // 仅更新 files 表中的 smart_name，严禁修改 path 和 name。
      // smart_name_template_source='user'：本路径由用户在整理页（批量文件命名处）显式发起
      // 批量更名并保存最终名称，属于「模板套用维度」的人工保存；
      // smart_name_source（核心名来源：'ai'/'machine'/NULL）与本路径无关，保持不动，
      // 因为批量更名只改变外层展示名，不重新生成核心名。
      db.prepare(
        `
        UPDATE files
        SET smart_name = ?, smart_name_template_source = 'user', modified_at = CURRENT_TIMESTAMP
        WHERE file_fingerprint = ?
      `
      ).run(newSmartName, wfRow.file_fingerprint)

      // 确保 raw_smart_name 存在且不带扩展名，落 files.raw_smart_name 列
      const existingRow = db
        .prepare(
          `
        SELECT raw_smart_name FROM files WHERE file_fingerprint = ?
      `
        )
        .get(wfRow.file_fingerprint) as { raw_smart_name?: string } | undefined

      if (!existingRow?.raw_smart_name) {
        const fileExt = path.extname(wfRow.path || wfRow.name || '').replace(/^\./, '')
        let raw = wfRow.name || ''
        if (fileExt) {
          raw = raw.replace(new RegExp(`\\.${fileExt}$`, 'i'), '')
        }
        raw = raw.replace(/\.[a-zA-Z0-9]{1,10}$/i, '').trim()
        const rawSmartName =
          raw ||
          path.basename(
            wfRow.name || wfRow.path || '',
            path.extname(wfRow.name || wfRow.path || '')
          )
        db.prepare(
          `
          UPDATE files SET raw_smart_name = ? WHERE file_fingerprint = ?
        `
        ).run(rawSmartName, wfRow.file_fingerprint)
      }

      // 记录本次生效的命名模板到 file_contents.meta
      const contentRow = db
        .prepare(
          `
        SELECT meta FROM file_contents WHERE file_fingerprint = ?
      `
        )
        .get(wfRow.file_fingerprint) as { meta: string } | undefined

      let metaObj: Record<string, any> = {}
      try {
        if (contentRow?.meta) {
          metaObj = JSON.parse(contentRow.meta)
        }
      } catch {
        metaObj = {}
      }

      metaObj.naming_template = namingTemplate

      db.prepare(
        `
        INSERT INTO file_contents (file_fingerprint, meta)
        VALUES (?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET meta = excluded.meta
      `
      ).run(JSON.stringify(metaObj), wfRow.file_fingerprint)
    } catch (err) {
      logger.warn(
        LogCategory.DATABASE_SERVICE,
        `更新智能文件名数据库记录失败 fileId=${fileId}:`,
        err
      )
    }
  }
}

export const namingDSLEngine = new NamingDSLEngine()
